import { createHash } from 'node:crypto';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../shared/host';
import type { AnthropicCacheTtl } from './anthropic-prompt-cache';

export const MODEL_CACHE_COMPAT_TABLE = 'model_cache_compat';
const PROMPT_CACHE_SETTINGS_TABLE = 'model_settings';
const PROMPT_CACHE_SETTINGS_ID = 'prompt-cache';

export const EXPLICIT_CACHE_REJECTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OPAQUE_CACHE_REJECTION_TTL_MS = 24 * 60 * 60 * 1000;

export type CacheRejectionEvidence = 'explicit' | 'opaque';
export type CacheRejectionScope = 'prompt_cache' | 'extended_ttl' | 'thinking_param';

export interface RouteCacheCompatRecord extends Item {
  supportsPromptCache?: false;
  promptCacheEvidence?: CacheRejectionEvidence;
  promptCacheLearnedAt?: number;
  promptCacheExpiresAt?: number;
  supportsExtendedTtl?: false;
  extendedTtlEvidence?: CacheRejectionEvidence;
  extendedTtlLearnedAt?: number;
  extendedTtlExpiresAt?: number;
  supportsThinkingParam?: false;
  thinkingParamEvidence?: CacheRejectionEvidence;
  thinkingParamLearnedAt?: number;
  thinkingParamExpiresAt?: number;
}

export interface RouteCachePolicy {
  allowPromptCache: boolean;
  allowExtendedTtl: boolean;
  allowThinkingParam?: boolean;
}

export interface CacheCompatPort {
  readPolicy(routeKey: string, nowMs?: number): RouteCachePolicy;
  recordRejection(routeKey: string, scope: CacheRejectionScope, evidence: CacheRejectionEvidence, nowMs?: number): void;
}

export interface PromptCachePreferences {
  ttl: AnthropicCacheTtl;
  expiryCompactionEnabled: boolean;
}

const KNOWN_CACHE_FIELDS = new Set(['prompt_cache_key', 'prompt_cache_retention', 'cache_control', 'ttl']);

// Hard unrelated errors (auth, billing, rate limits, context length, content safety) must never
// trigger cache-option downgrade retries or poison route cache compatibility.
const HARD_UNRELATED_ERROR_CODE_RE =
  /auth|permission|forbidden|quota|billing|rate.?limit|model.?not.?found|context|length|content.?filter|policy/iu;

const HARD_UNRELATED_ERROR_BODY_RE =
  /api.?key|unauthori[sz]ed|authentication|permission\s+denied|quota|rate.?limit|model.{0,30}(?:not\s+found|does\s+not\s+exist)|context.{0,25}(?:length|limit)|prompt\s+is\s+too\s+long|content.?filter|content.?policy|\u9274\u6743|\u8ba4\u8bc1\u5931\u8d25|\u989d\u5ea6|\u9650\u6d41|\u6a21\u578b\u4e0d\u5b58\u5728|\u4e0a\u4e0b\u6587.{0,8}(?:\u8d85|\u957f)|\u5185\u5bb9\u5ba1\u6838/iu;

const GENERIC_UNRELATED_ERROR_BODY_RE =
  /invalid.{0,15}value|missing\s+required|(?:field|parameter|property|argument)\s+(?:is\s+)?required|invalid\s+type|\u53c2\u6570\u503c/iu;

const EXPLICIT_TTL_RE =
  /(?:unsupported|not\s+supported|unknown|unrecognized|unexpected|invalid|\u672a\u77e5|\u4e0d\u652f\u6301).{0,80}(?:extended[-_]cache[-_]ttl|ephemeral[-_]1h|cache_control\.ttl|\bttl\b)|(?:extended[-_]cache[-_]ttl|ephemeral[-_]1h|cache_control\.ttl|\bttl\b).{0,80}(?:unsupported|not\s+supported|unknown|unrecognized|unexpected|invalid|\u672a\u77e5|\u4e0d\u652f\u6301)/iu;

const EXPLICIT_CACHE_FIELD_RE =
  /(?:unsupported|not\s+supported|unknown|unrecognized|unexpected|invalid|\u672a\u77e5|\u4e0d\u652f\u6301|\u4e0d\u63a5\u53d7|\u65e0\u6cd5\u8bc6\u522b).{0,80}(?:prompt_cache_(?:key|retention)|cache_control)|(?:prompt_cache_(?:key|retention)|cache_control).{0,80}(?:unsupported|not\s+supported|unknown|unrecognized|unexpected|invalid|\u672a\u77e5|\u4e0d\u652f\u6301|\u4e0d\u63a5\u53d7|\u65e0\u6cd5\u8bc6\u522b)/iu;

function classifyCacheParamPath(rawParam: string): 'extended_ttl' | 'prompt_cache' | undefined {
  const normalized = rawParam.trim().toLowerCase();
  if (!normalized) return undefined;
  const segments = normalized.split(/[.[\]]+/u).filter(Boolean);
  if (segments.length === 0) return undefined;
  const leaf = segments[segments.length - 1]!;
  if (leaf === 'ttl' && (segments.length === 1 || segments.includes('cache_control'))) {
    return 'extended_ttl';
  }
  if (KNOWN_CACHE_FIELDS.has(leaf) && leaf !== 'ttl') {
    return 'prompt_cache';
  }
  if (segments.includes('cache_control')) {
    return leaf === 'ttl' ? 'extended_ttl' : 'prompt_cache';
  }
  if (segments.includes('prompt_cache_key') || segments.includes('prompt_cache_retention')) {
    return 'prompt_cache';
  }
  return undefined;
}

/**
 * Returns true when an HTTP 400 body clearly represents an unrelated client/business error
 * (auth, billing, rate limit, content safety, or explicit non-cache parameter error) that
 * should not trigger prompt-cache or search-tool downgrade retries.
 */
export function isUnrelatedClient400(bodyText: string): boolean {
  return classifyCacheOptionRejection(400, bodyText) === undefined;
}

export function cacheCompatRouteKey(params: {
  connectionId: string;
  destination: string;
  protocol: string;
  modelId: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([params.connectionId, params.destination, params.protocol, params.modelId]))
    .digest('hex');
}

function isActiveNegative(
  disabledFlag: false | undefined,
  learnedAt: number | undefined,
  expiresAt: number | undefined,
  evidence: CacheRejectionEvidence | undefined,
  nowMs: number,
): boolean {
  if (disabledFlag !== false) return false;
  if (typeof learnedAt !== 'number' || !Number.isFinite(learnedAt) || learnedAt > nowMs) return false;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  if (evidence !== 'explicit' && evidence !== 'opaque') return false;
  const maxDuration = evidence === 'explicit' ? EXPLICIT_CACHE_REJECTION_TTL_MS : OPAQUE_CACHE_REJECTION_TTL_MS;
  return expiresAt <= learnedAt + maxDuration;
}

/**
 * Classifies an HTTP 400 upstream error response to determine whether it is a deterministic
 * rejection of optional prompt-caching parameters (`explicit`), an opaque candidate eligible
 * for single-shot stripped retry (`opaque`), or an unrelated client/business error (`undefined`).
 */
export function classifyCacheOptionRejection(
  status: number,
  bodyText: string,
): { scope: 'extended_ttl' | 'prompt_cache' | 'any'; evidence: CacheRejectionEvidence } | undefined {
  if (status !== 400) return undefined;
  const trimmed = bodyText.trim().slice(0, 16_384);
  let messageBody = trimmed;
  let hasGenericUnrelatedCode = false;

  try {
    let cursor: unknown = JSON.parse(trimmed);
    for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object' && !Array.isArray(cursor); depth += 1) {
      const obj = cursor as Data;
      if (obj.param !== undefined && obj.param !== null && obj.param !== '') {
        const matched = classifyCacheParamPath(String(obj.param));
        if (!matched) return undefined;
        return { scope: matched, evidence: 'explicit' };
      }
      if (obj.code === 'UNKNOWN_FIELD' && obj.data && typeof obj.data === 'object') {
        const matched = classifyCacheParamPath(String((obj.data as Data).field ?? ''));
        if (!matched) return undefined;
        return { scope: matched, evidence: 'explicit' };
      }
      if (typeof obj.message === 'string' && obj.message.trim()) {
        messageBody = obj.message;
      }
      for (const tag of [obj.code, obj.type]) {
        if (typeof tag === 'string') {
          if (HARD_UNRELATED_ERROR_CODE_RE.test(tag)) return undefined;
          if (/invalid.?(?:value|type)|missing.?required/iu.test(tag)) {
            hasGenericUnrelatedCode = true;
          }
        }
      }
      cursor = obj.error;
    }
  } catch {
    // Non-JSON 400 response bodies still proceed to text pattern checks.
  }

  if (HARD_UNRELATED_ERROR_BODY_RE.test(messageBody)) return undefined;
  if (EXPLICIT_TTL_RE.test(messageBody)) {
    return { scope: 'extended_ttl', evidence: 'explicit' };
  }
  if (EXPLICIT_CACHE_FIELD_RE.test(messageBody)) {
    return { scope: 'prompt_cache', evidence: 'explicit' };
  }
  if (hasGenericUnrelatedCode || GENERIC_UNRELATED_ERROR_BODY_RE.test(messageBody)) {
    return undefined;
  }
  return { scope: 'any', evidence: 'opaque' };
}

export function createCacheCompatPort(store: Store): CacheCompatPort {
  return {
    readPolicy(routeKey: string, nowMs = Date.now()): RouteCachePolicy {
      const record = store.get<RouteCacheCompatRecord>(MODEL_CACHE_COMPAT_TABLE, routeKey);
      if (!record) return { allowPromptCache: true, allowExtendedTtl: true, allowThinkingParam: true };
      const cacheBlocked = isActiveNegative(
        record.supportsPromptCache,
        record.promptCacheLearnedAt,
        record.promptCacheExpiresAt,
        record.promptCacheEvidence,
        nowMs,
      );
      const ttlBlocked = isActiveNegative(
        record.supportsExtendedTtl,
        record.extendedTtlLearnedAt,
        record.extendedTtlExpiresAt,
        record.extendedTtlEvidence,
        nowMs,
      );
      const thinkingBlocked = isActiveNegative(
        record.supportsThinkingParam,
        record.thinkingParamLearnedAt,
        record.thinkingParamExpiresAt,
        record.thinkingParamEvidence,
        nowMs,
      );
      return {
        allowPromptCache: !cacheBlocked,
        allowExtendedTtl: !cacheBlocked && !ttlBlocked,
        allowThinkingParam: !thinkingBlocked,
      };
    },
    recordRejection(
      routeKey: string,
      scope: CacheRejectionScope,
      evidence: CacheRejectionEvidence,
      nowMs = Date.now(),
    ): void {
      const existing = store.get<RouteCacheCompatRecord>(MODEL_CACHE_COMPAT_TABLE, routeKey);
      const ttlMs = evidence === 'explicit' ? EXPLICIT_CACHE_REJECTION_TTL_MS : OPAQUE_CACHE_REJECTION_TTL_MS;
      const next: RouteCacheCompatRecord = {
        ...(existing ?? { id: routeKey }),
        id: routeKey,
      };
      if (scope === 'prompt_cache') {
        next.supportsPromptCache = false;
        next.promptCacheEvidence = evidence;
        next.promptCacheLearnedAt = nowMs;
        next.promptCacheExpiresAt = nowMs + ttlMs;
      } else if (scope === 'thinking_param') {
        next.supportsThinkingParam = false;
        next.thinkingParamEvidence = evidence;
        next.thinkingParamLearnedAt = nowMs;
        next.thinkingParamExpiresAt = nowMs + ttlMs;
      } else {
        next.supportsExtendedTtl = false;
        next.extendedTtlEvidence = evidence;
        next.extendedTtlLearnedAt = nowMs;
        next.extendedTtlExpiresAt = nowMs + ttlMs;
      }
      store.put<RouteCacheCompatRecord>(MODEL_CACHE_COMPAT_TABLE, next);
    },
  };
}

export function readPromptCachePreferences(store: Store): PromptCachePreferences {
  const row = store.get<Item & { ttl?: unknown; expiryCompactionEnabled?: unknown }>(
    PROMPT_CACHE_SETTINGS_TABLE,
    PROMPT_CACHE_SETTINGS_ID,
  );
  return {
    ttl: row?.ttl === '1h' ? '1h' : '5m',
    expiryCompactionEnabled: row?.expiryCompactionEnabled !== false,
  };
}

export function savePromptCachePreferences(
  store: Store,
  patch: Partial<PromptCachePreferences>,
): PromptCachePreferences {
  const current = readPromptCachePreferences(store);
  const next: PromptCachePreferences = {
    ttl: patch.ttl === '1h' ? '1h' : patch.ttl === '5m' ? '5m' : current.ttl,
    expiryCompactionEnabled:
      typeof patch.expiryCompactionEnabled === 'boolean'
        ? patch.expiryCompactionEnabled
        : current.expiryCompactionEnabled,
  };
  store.put(PROMPT_CACHE_SETTINGS_TABLE, {
    id: PROMPT_CACHE_SETTINGS_ID,
    ttl: next.ttl,
    expiryCompactionEnabled: next.expiryCompactionEnabled,
    updatedAt: Date.now(),
  });
  return next;
}

export function createPromptCacheSettingsHandlers(store: Store): Handlers {
  return {
    'models.getPromptCacheSettings': () => readPromptCachePreferences(store),
    'models.savePromptCacheSettings': (input) => {
      const ttl = input.ttl;
      if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') {
        throw new HostError('INVALID_MODEL_INPUT', { field: 'ttl' });
      }
      const expiryCompactionEnabled = input.expiryCompactionEnabled;
      if (expiryCompactionEnabled !== undefined && typeof expiryCompactionEnabled !== 'boolean') {
        throw new HostError('INVALID_MODEL_INPUT', { field: 'expiryCompactionEnabled' });
      }
      return savePromptCachePreferences(store, {
        ...(ttl ? { ttl } : {}),
        ...(expiryCompactionEnabled !== undefined ? { expiryCompactionEnabled } : {}),
      });
    },
  };
}
