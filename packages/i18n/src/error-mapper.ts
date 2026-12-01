/**
 * Shared HostError-to-localized-message mapper usable across Desktop, Mobile,
 * and Main process surfaces.
 */

import { enErrors } from './catalogs/en/errors';
import { zhCNErrors } from './catalogs/zh-CN/errors';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';

export type ErrorCatalogKey = keyof typeof enErrors;

export interface FormattedHostError {
  readonly code: string;
  readonly message: string;
  readonly technicalCode?: string;
}

const errorTranslators = new Map<SupportedLocale, ReturnType<typeof createTranslate<typeof enErrors>>>();

function errorTranslator(locale: SupportedLocale) {
  const cached = errorTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enErrors,
    translations: { 'zh-CN': zhCNErrors },
    locale,
  });
  errorTranslators.set(locale, created);
  return created;
}

function classifyFallbackKey(code: string): ErrorCatalogKey {
  if (!code) return 'errors.fallback.generic';
  if (code.includes('CANCEL')) return 'errors.fallback.cancelled';
  if (code.includes('CONFLICT') || code.includes('STALE')) return 'errors.fallback.conflict';
  if (code.endsWith('_NOT_FOUND') || code === 'NOT_FOUND') return 'errors.fallback.notFound';
  if (code.startsWith('INVALID_') || code.includes('MALFORMED')) return 'errors.fallback.invalidInput';
  if (
    code.includes('DENIED') ||
    code.includes('FORBIDDEN') ||
    code.includes('UNAUTHORIZED') ||
    code.includes('PERMISSION') ||
    code.includes('OUT_OF_SCOPE') ||
    code.includes('BLOCKED')
  ) {
    return 'errors.fallback.permission';
  }
  if (code.startsWith('BROWSER_')) return 'errors.fallback.browser';
  if (
    code.startsWith('CHANNEL_') ||
    code.startsWith('FEISHU_') ||
    code.startsWith('TELEGRAM_') ||
    code.startsWith('SLACK_')
  ) {
    return 'errors.fallback.channel';
  }
  if (
    code.startsWith('MODEL_') ||
    code.startsWith('PROVIDER_') ||
    code.startsWith('ROUTE_') ||
    code.startsWith('OAUTH_')
  ) {
    return 'errors.fallback.model';
  }
  if (code.startsWith('REMOTE_') || code.startsWith('RELAY_') || code.startsWith('PAIR_')) {
    return 'errors.fallback.remote';
  }
  if (code.startsWith('STORAGE_') || code.startsWith('SQLITE_') || code.startsWith('VAULT_')) {
    return 'errors.fallback.storage';
  }
  if (code.includes('NETWORK') || code.includes('TIMEOUT') || code.includes('UNREACHABLE')) {
    return 'errors.fallback.network';
  }
  return 'errors.fallback.generic';
}

export function extractErrorCode(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error.trim();
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; error?: unknown; message?: unknown };
    if (typeof rec.code === 'string' && rec.code.trim()) return rec.code.trim();
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
    if (typeof rec.message === 'string' && /^[A-Z][A-Z0-9_]+$/.test(rec.message.trim())) {
      return rec.message.trim();
    }
  }
  return '';
}

export function formatHostError(error: unknown, locale: SupportedLocale): FormattedHostError {
  const t = errorTranslator(locale);
  const code = extractErrorCode(error);
  const exactKey = `errors.host.${code}` as ErrorCatalogKey;
  if (code && Object.hasOwn(enErrors, exactKey)) {
    return {
      code,
      message: (t as (key: ErrorCatalogKey) => string)(exactKey),
      technicalCode: code,
    };
  }
  const fallbackKey = classifyFallbackKey(code);
  return {
    code: code || 'UNKNOWN',
    message: (t as (key: ErrorCatalogKey) => string)(fallbackKey),
    technicalCode: code || undefined,
  };
}
