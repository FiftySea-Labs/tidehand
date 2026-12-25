/**
 * Shared HostError-to-localized-message mapper usable across Desktop, Mobile,
 * and Main process surfaces.
 */

import { enErrors } from './catalogs/en/errors';
import { zhCNErrors } from './catalogs/zh-CN/errors';
import { lookupBuiltinToolLabel } from './execution-format';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';

export type ErrorCatalogKey = keyof typeof enErrors;

export interface HostErrorDetails {
  readonly status?: unknown;
  readonly toolName?: unknown;
  readonly reason?: unknown;
  readonly retryAfterMs?: unknown;
  readonly reservePercent?: unknown;
  readonly timeoutKind?: unknown;
  readonly timeoutMs?: unknown;
  readonly limitKind?: unknown;
  readonly maxBytes?: unknown;
  readonly actualBytes?: unknown;
  readonly maxFiles?: unknown;
  readonly actualFiles?: unknown;
  readonly path?: unknown;
  readonly name?: unknown;
  readonly outputLimit?: {
    readonly outputTokens?: unknown;
    readonly reasoningTokens?: unknown;
    readonly reasoningDominated?: unknown;
  };
  readonly toolLoop?: {
    readonly kind?: unknown;
    readonly count?: unknown;
    readonly toolName?: unknown;
    readonly toolLabel?: unknown;
  };
  readonly toolDenial?: {
    readonly code?: unknown;
    readonly toolName?: unknown;
    readonly kind?: unknown;
    readonly count?: unknown;
  };
  readonly candidates?: ReadonlyArray<{
    readonly connectionName?: unknown;
    readonly modelId?: unknown;
    readonly reason?: unknown;
  }>;
  readonly [key: string]: unknown;
}

export interface FormattedHostError {
  readonly code: string;
  readonly message: string;
  readonly technicalCode?: string;
}

export interface FormatHostErrorOptions {
  /** Selects recovery phrasing when the surface shows a schedule link instead of a direct Retry button. */
  readonly actionMode?: 'retry' | 'schedule';
}

/**
 * Alias table collapsing equivalent host error codes onto canonical catalog keys.
 */
const HOST_ERROR_ALIASES: Readonly<Record<string, string>> = {
  MODEL_VERSION_CONFLICT: 'VERSION_CONFLICT',
  FLOW_INPUT_REQUIRED: 'INVALID_INPUT',
  INVALID_FLOW_INPUT: 'INVALID_INPUT',
  INVALID_FIELD: 'INVALID_INPUT',
  MODEL_ACCOUNT_CHANGED: 'MODEL_LOCAL_ACCOUNT_REAUTHORIZE',
  CREDENTIAL_REQUIRED: 'MODEL_AUTH_REQUIRED',
  KEYCHAIN_UNAVAILABLE: 'MODEL_AUTH_REQUIRED',
  MODEL_DISABLED: 'MODEL_CONNECTION_DISABLED',
  MODEL_UNAVAILABLE: 'MODEL_SELECTION_REQUIRED',
  MODEL_NOT_CONFIGURED: 'MODEL_SELECTION_REQUIRED',
  NO_MODEL: 'MODEL_SELECTION_REQUIRED',
  MODEL_RUNTIME_DISCONNECTED: 'MODEL_RUNTIME_MISSING',
  MODEL_RUNTIME_SETUP_FAILED: 'MODEL_RUNTIME_MISSING',
  MODEL_RUNTIME_ASSET_UNAVAILABLE: 'MODEL_RUNTIME_DOWNLOAD_FAILED',
  MODEL_RUNTIME_DOWNLOAD_SOURCE: 'MODEL_RUNTIME_VERIFICATION_FAILED',
  MCP_COMMAND_CHANGED: 'MCP_COMMAND_INVALID',
  CHANNEL_CONNECT_FAILED: 'CHANNEL_NETWORK_ERROR',
  BROWSER_REF_INVALID: 'BROWSER_STALE_REF',
  BROWSER_SCRIPT_SYNTAX_ERROR: 'BROWSER_SCRIPT_FAILED',
  AUTHORIZE_REQUEST_NOT_FOUND: 'LOCAL_API_CLIENT_NOT_FOUND',
  DICTATION_AUDIO_TOO_LARGE: 'DICTATION_AUDIO_INVALID',
  DICTATION_AUDIO_REQUIRED: 'DICTATION_AUDIO_INVALID',
  TOOL_GRANT_CHANGED: 'TOOL_PERMISSION_REQUIRED',
  RUN_NOT_FOUND: 'NOT_FOUND',
  TRANSPORT_CLOSED: 'HOST_OFFLINE',
  UNAVAILABLE: 'ACTION_UNSUPPORTED',
  WEB_SEARCH_UNAVAILABLE: 'WEB_SEARCH_NOT_CONFIGURED',
  WEB_SEARCH_SECRET_STORE_UNAVAILABLE: 'WEB_SEARCH_NOT_CONFIGURED',
};

const CANDIDATE_REASON_ALIASES: Readonly<Record<string, ErrorCatalogKey>> = {
  MODEL_TOOLS_UNVERIFIED: 'errors.candidate.MODEL_TOOLS_UNVERIFIED',
  MODEL_AUTH_REQUIRED: 'errors.candidate.MODEL_AUTH_REQUIRED',
  MODEL_AUTH_FAILED: 'errors.candidate.MODEL_AUTH_REQUIRED',
  MODEL_ACCOUNT_CHANGED: 'errors.candidate.MODEL_AUTH_REQUIRED',
  MODEL_CONNECTION_DISABLED: 'errors.candidate.MODEL_CONNECTION_DISABLED',
  MODEL_DISABLED: 'errors.candidate.MODEL_CONNECTION_DISABLED',
  MODEL_QUOTA_EXHAUSTED: 'errors.candidate.MODEL_QUOTA_EXHAUSTED',
  MODEL_QUOTA_BELOW_RESERVE: 'errors.candidate.MODEL_QUOTA_BELOW_RESERVE',
  MODEL_CREDITS_DISABLED: 'errors.candidate.MODEL_CREDITS_DISABLED',
  MODEL_ACCOUNT_PAUSED: 'errors.candidate.MODEL_ACCOUNT_PAUSED',
  MODEL_CONCURRENCY_LIMIT: 'errors.candidate.MODEL_CONCURRENCY_LIMIT',
  MODEL_UNVERIFIED: 'errors.candidate.MODEL_UNVERIFIED',
  MODEL_NOT_FOUND: 'errors.candidate.MODEL_NOT_FOUND',
  MODEL_CONNECTION_MISSING: 'errors.candidate.MODEL_NOT_FOUND',
  MODEL_EFFORT_UNAVAILABLE: 'errors.candidate.MODEL_EFFORT_UNAVAILABLE',
  MODEL_FAST_UNAVAILABLE: 'errors.candidate.MODEL_EFFORT_UNAVAILABLE',
  MODEL_IMAGES_UNSUPPORTED: 'errors.candidate.MODEL_IMAGES_UNSUPPORTED',
};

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

function extractDetails(error: unknown, explicit?: HostErrorDetails): HostErrorDetails | undefined {
  if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) return explicit;
  if (error && typeof error === 'object' && 'details' in error) {
    const raw = (error as { details?: unknown }).details;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as HostErrorDetails;
    }
  }
  return undefined;
}

function formatNoCandidateMessage(
  details: HostErrorDetails | undefined,
  t: ReturnType<typeof createTranslate<typeof enErrors>>,
): string {
  const candidates = Array.isArray(details?.candidates) ? details.candidates : undefined;
  const first = candidates?.[0];
  const target = [
    typeof first?.modelId === 'string' ? first.modelId : undefined,
    typeof first?.connectionName === 'string' ? first.connectionName : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  const reason =
    typeof details?.reason === 'string'
      ? details.reason
      : candidates?.find((item) => typeof item?.reason === 'string')?.reason;
  const reasonKey = typeof reason === 'string' ? CANDIDATE_REASON_ALIASES[reason] : undefined;
  if (!reasonKey) return t('errors.candidate.default');

  const prefix = target ? t('errors.candidate.prefixNamed', { target }) : t('errors.candidate.prefixGeneric');
  return (t as (key: ErrorCatalogKey, params: { prefix: string }) => string)(reasonKey, { prefix });
}

function formatReadableBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return `${Number.isInteger(kb) ? kb : kb.toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

function formatRetryAfterWindow(ms: number, locale: SupportedLocale): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (locale === 'zh-CN') {
    if (hours > 0 && minutes > 0) return `${hours} 小时 ${minutes} 分钟`;
    if (hours > 0) return `${hours} 小时`;
    return `${minutes} 分钟`;
  }
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

const OPAQUE_MCP_TOOL_NAME_RE = /^mcp_[0-9a-f]{16,}$/iu;

function resolveReadableToolLoopLabel(
  toolLoop: NonNullable<HostErrorDetails['toolLoop']>,
  locale: SupportedLocale,
  options?: { allowRawToolName?: boolean },
): string | undefined {
  const label = typeof toolLoop.toolLabel === 'string' ? toolLoop.toolLabel.trim() : '';
  if (label && !OPAQUE_MCP_TOOL_NAME_RE.test(label)) return label;
  const rawName = typeof toolLoop.toolName === 'string' ? toolLoop.toolName.trim() : '';
  if (rawName && !OPAQUE_MCP_TOOL_NAME_RE.test(rawName)) {
    const builtinLabel = lookupBuiltinToolLabel(rawName, locale);
    if (builtinLabel) return builtinLabel;
    if (options?.allowRawToolName !== false) return rawName;
  }
  return undefined;
}

const TOOL_DENIAL_CATALOG_KEYS: Readonly<Record<string, ErrorCatalogKey>> = {
  shell_disabled: 'errors.host.MODEL_TOOL_DENIED_SHELL_DISABLED',
  plan_mode_readonly: 'errors.host.MODEL_TOOL_DENIED_PLAN_MODE',
  strict_mode_disabled: 'errors.host.MODEL_TOOL_DENIED_STRICT_MODE',
  native_file_tools_disabled: 'errors.host.MODEL_TOOL_DENIED_STRICT_MODE',
  workspace_unbound: 'errors.host.MODEL_TOOL_DENIED_WORKSPACE_UNBOUND',
  workspace_write_disabled: 'errors.host.MODEL_TOOL_DENIED_WORKSPACE_WRITE_DISABLED',
  computer_use_disabled: 'errors.host.MODEL_TOOL_DENIED_COMPUTER_USE_DISABLED',
  headless_chrome_blocked: 'errors.host.MODEL_TOOL_DENIED_HEADLESS_CHROME',
  data_root_protected: 'errors.host.MODEL_TOOL_DENIED_DATA_ROOT',
  keychain_protected: 'errors.host.MODEL_TOOL_DENIED_KEYCHAIN',
  runtime_token_protected: 'errors.host.MODEL_TOOL_DENIED_RUNTIME_TOKEN',
  sensitive_path_protected: 'errors.host.MODEL_TOOL_DENIED_SENSITIVE_PATH',
  project_metadata_protected: 'errors.host.MODEL_TOOL_DENIED_PROJECT_METADATA',
  immutable_dir_protected: 'errors.host.MODEL_TOOL_DENIED_IMMUTABLE_DIR',
  runtime_dir_protected: 'errors.host.MODEL_TOOL_DENIED_RUNTIME_DIR',
  outside_workspace: 'errors.host.MODEL_TOOL_DENIED_OUTSIDE_WORKSPACE',
  readonly_dir_protected: 'errors.host.MODEL_TOOL_DENIED_READONLY_DIR',
  native_web_denied: 'errors.host.MODEL_TOOL_DENIED_NATIVE_WEB',
  group_sharing_changed: 'errors.host.MODEL_TOOL_DENIED_GROUP_SHARING_CHANGED',
  suppressed_tool: 'errors.host.MODEL_TOOL_DENIED_SUPPRESSED_TOOL',
  unauthorized_tool: 'errors.host.MODEL_TOOL_DENIED',
  user_denied: 'errors.host.MODEL_TOOL_DENIED_USER_DENIED',
  approval_unavailable: 'errors.host.MODEL_TOOL_DENIED_APPROVAL_UNAVAILABLE',
  approval_error: 'errors.host.MODEL_TOOL_DENIED_APPROVAL_ERROR',
  path_guard_denied: 'errors.host.MODEL_TOOL_DENIED_PATH_GUARD',
  policy_denied: 'errors.host.MODEL_TOOL_DENIED_POLICY',
};

const ACP_REJECTED_CODE_RE = /^ACP_PERMISSION_REJECTED:\s*.+\(([a-z0-9_]+)\)\s*$/iu;

function resolveToolDenialCodeFromDetails(details: HostErrorDetails | undefined): string | undefined {
  if (!details) return undefined;
  const structuredCode =
    details.toolDenial && typeof details.toolDenial === 'object' && typeof details.toolDenial.code === 'string'
      ? details.toolDenial.code.trim()
      : '';
  if (structuredCode && Object.hasOwn(TOOL_DENIAL_CATALOG_KEYS, structuredCode)) {
    return structuredCode;
  }
  const protocolMessage = typeof details.protocolMessage === 'string' ? details.protocolMessage.trim() : '';
  if (protocolMessage) {
    const match = ACP_REJECTED_CODE_RE.exec(protocolMessage);
    const parsedCode = match?.[1]?.trim();
    if (parsedCode && Object.hasOwn(TOOL_DENIAL_CATALOG_KEYS, parsedCode)) {
      return parsedCode;
    }
  }
  return undefined;
}

/**
 * Formats a concise, sanitized diagnostic summary for `errorDetail.toolDenial`
 * suitable for technical details panels and delegation failure summaries.
 */
export function formatToolDenialSummary(toolDenial: HostErrorDetails['toolDenial'] | undefined): string | undefined {
  if (!toolDenial || typeof toolDenial !== 'object') return undefined;
  const code = typeof toolDenial.code === 'string' && toolDenial.code.trim() ? toolDenial.code.trim() : '';
  if (!code) return undefined;
  const toolName =
    typeof toolDenial.toolName === 'string' && toolDenial.toolName.trim() ? toolDenial.toolName.trim() : '';
  const count =
    typeof toolDenial.count === 'number' && Number.isFinite(toolDenial.count) && toolDenial.count > 1
      ? Math.round(toolDenial.count)
      : undefined;
  const base = toolName ? `${toolName} (${code})` : code;
  return count !== undefined ? `${base} ×${count}` : base;
}

/**
 * Formats a concise, human-readable diagnostic summary for `errorDetail.toolLoop`
 * suitable for collapsible technical details and parent-BOT failure summaries.
 */
export function formatToolLoopSummary(toolLoop: HostErrorDetails['toolLoop'] | undefined): string | undefined {
  if (!toolLoop || typeof toolLoop !== 'object') return undefined;
  const kind = typeof toolLoop.kind === 'string' && toolLoop.kind.trim() ? toolLoop.kind.trim() : '';
  const count =
    typeof toolLoop.count === 'number' && Number.isFinite(toolLoop.count) && toolLoop.count > 0
      ? Math.round(toolLoop.count)
      : 0;
  if (!kind || count <= 0) return undefined;
  const label = typeof toolLoop.toolLabel === 'string' && toolLoop.toolLabel.trim() ? toolLoop.toolLabel.trim() : '';
  const rawName = typeof toolLoop.toolName === 'string' && toolLoop.toolName.trim() ? toolLoop.toolName.trim() : '';
  const tool = label || rawName;
  return tool ? `${kind} ×${count} · ${tool}` : `${kind} ×${count}`;
}

function resolveWrappedUnknownCutoffCode(details: HostErrorDetails | undefined): string | undefined {
  if (!details) return undefined;
  const rawCode = typeof details.code === 'string' ? details.code.trim() : '';
  const rawReason = typeof details.reason === 'string' ? details.reason.trim() : '';
  const candidates = [rawCode, rawReason];
  for (const value of candidates) {
    if (!value) continue;
    if (value === 'MODEL_TOOL_LOOP_DETECTED' || value.startsWith('MODEL_TOOL_LOOP_DETECTED ')) {
      return 'MODEL_TOOL_LOOP_DETECTED';
    }
    if (value === 'MODEL_PROTOCOL_TIMEOUT' || value.startsWith('MODEL_PROTOCOL_TIMEOUT ')) {
      return 'MODEL_PROTOCOL_TIMEOUT';
    }
    if (value === 'MODEL_TURN_STALL_TIMEOUT' || value.startsWith('MODEL_TURN_STALL_TIMEOUT ')) {
      return 'MODEL_TURN_STALL_TIMEOUT';
    }
    if (value === 'MODEL_REPETITION_LOOP_DETECTED' || value.startsWith('MODEL_REPETITION_LOOP_DETECTED ')) {
      return 'MODEL_REPETITION_LOOP_DETECTED';
    }
  }
  if (details.toolLoop && typeof details.toolLoop === 'object') {
    return 'MODEL_TOOL_LOOP_DETECTED';
  }
  return undefined;
}

function adaptExecutionUnknownMessage(
  message: string,
  t: ReturnType<typeof createTranslate<typeof enErrors>>,
  actionMode: 'retry' | 'schedule' | undefined,
): string {
  if (actionMode !== 'schedule') return message;
  const retryClause = t('errors.host.EXECUTION_UNKNOWN_RETRY_CLAUSE');
  const scheduleClause = t('errors.host.EXECUTION_UNKNOWN_SCHEDULE_CLAUSE');
  return message.endsWith(retryClause)
    ? `${message.slice(0, message.length - retryClause.length)}${scheduleClause}`
    : message;
}

export function formatHostError(
  error: unknown,
  locale: SupportedLocale,
  explicitDetails?: HostErrorDetails,
  options?: FormatHostErrorOptions,
): FormattedHostError {
  const t = errorTranslator(locale);
  const code = extractErrorCode(error);
  const details = extractDetails(error, explicitDetails);

  if (code === 'MODEL_NO_ELIGIBLE_CANDIDATE') {
    return {
      code,
      message: formatNoCandidateMessage(details, t),
      technicalCode: code,
    };
  }

  const toolName =
    typeof details?.toolName === 'string' && details.toolName.trim() ? details.toolName.trim() : undefined;
  const httpStatus = typeof details?.status === 'number' ? details.status : undefined;

  if (code === 'MCP_INVALID_SCHEMA' && toolName) {
    return { code, message: t('errors.host.MCP_INVALID_SCHEMA_NAMED', { toolName }), technicalCode: code };
  }
  if (code === 'MCP_DUPLICATE_TOOL' && toolName) {
    return { code, message: t('errors.host.MCP_DUPLICATE_TOOL_NAMED', { toolName }), technicalCode: code };
  }
  if (code === 'MCP_CONNECTION_FAILED' && httpStatus !== undefined) {
    return { code, message: t('errors.host.MCP_CONNECTION_FAILED_HTTP', { status: httpStatus }), technicalCode: code };
  }
  if (code === 'SKILL_DOWNLOAD_FAILED' && httpStatus !== undefined) {
    return { code, message: t('errors.host.SKILL_DOWNLOAD_FAILED_HTTP', { status: httpStatus }), technicalCode: code };
  }
  if (code === 'SKILL_FILE_FORBIDDEN') {
    const path = typeof details?.path === 'string' && details.path.trim() ? details.path.trim() : undefined;
    if (path) {
      return { code, message: t('errors.host.SKILL_FILE_FORBIDDEN_PATH', { path }), technicalCode: code };
    }
  }
  if (code === 'SKILL_ALREADY_EXISTS') {
    const name = typeof details?.name === 'string' && details.name.trim() ? details.name.trim() : undefined;
    if (name) {
      return { code, message: t('errors.host.SKILL_ALREADY_EXISTS_NAMED', { name }), technicalCode: code };
    }
  }
  if (code === 'RESOURCE_TOO_LARGE') {
    const limitKind = typeof details?.limitKind === 'string' ? details.limitKind : undefined;
    const maxBytes =
      typeof details?.maxBytes === 'number' && Number.isFinite(details.maxBytes) && details.maxBytes > 0
        ? details.maxBytes
        : undefined;
    const actualBytes =
      typeof details?.actualBytes === 'number' && Number.isFinite(details.actualBytes) && details.actualBytes > 0
        ? details.actualBytes
        : undefined;
    const maxFiles =
      typeof details?.maxFiles === 'number' && Number.isFinite(details.maxFiles) && details.maxFiles > 0
        ? Math.round(details.maxFiles)
        : undefined;
    const actualFiles =
      typeof details?.actualFiles === 'number' && Number.isFinite(details.actualFiles) && details.actualFiles > 0
        ? Math.round(details.actualFiles)
        : undefined;
    const path = typeof details?.path === 'string' && details.path.trim() ? details.path.trim() : undefined;

    if (limitKind === 'skill_manifest' && maxBytes !== undefined) {
      return {
        code,
        message:
          actualBytes !== undefined
            ? t('errors.host.RESOURCE_TOO_LARGE_SKILL_MANIFEST', {
                actual: formatReadableBytes(actualBytes),
                limit: formatReadableBytes(maxBytes),
              })
            : t('errors.host.RESOURCE_TOO_LARGE_SKILL_MANIFEST_LIMIT', {
                limit: formatReadableBytes(maxBytes),
              }),
        technicalCode: code,
      };
    }
    if (limitKind === 'skill_archive' && maxBytes !== undefined) {
      return {
        code,
        message:
          actualBytes !== undefined
            ? t('errors.host.RESOURCE_TOO_LARGE_SKILL_ARCHIVE', {
                actual: formatReadableBytes(actualBytes),
                limit: formatReadableBytes(maxBytes),
              })
            : t('errors.host.RESOURCE_TOO_LARGE_SKILL_ARCHIVE_LIMIT', {
                limit: formatReadableBytes(maxBytes),
              }),
        technicalCode: code,
      };
    }
    if (limitKind === 'skill_files' && maxFiles !== undefined) {
      return {
        code,
        message:
          actualFiles !== undefined
            ? t('errors.host.RESOURCE_TOO_LARGE_SKILL_FILES', {
                actual: String(actualFiles),
                limit: String(maxFiles),
              })
            : t('errors.host.RESOURCE_TOO_LARGE_SKILL_FILES_LIMIT', {
                limit: String(maxFiles),
              }),
        technicalCode: code,
      };
    }
    if (limitKind === 'skill_single_file' && maxBytes !== undefined && path) {
      return {
        code,
        message: t('errors.host.RESOURCE_TOO_LARGE_SKILL_SINGLE_FILE', {
          path,
          limit: formatReadableBytes(maxBytes),
        }),
        technicalCode: code,
      };
    }
    if (maxBytes !== undefined) {
      return {
        code,
        message: t('errors.host.RESOURCE_TOO_LARGE_LIMIT', { limit: formatReadableBytes(maxBytes) }),
        technicalCode: code,
      };
    }
  }
  const retryAfterMs =
    typeof details?.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) && details.retryAfterMs > 0
      ? details.retryAfterMs
      : undefined;
  if (code === 'MODEL_OPENCODE_FREE_LIMIT' && retryAfterMs !== undefined) {
    return {
      code,
      message: t('errors.host.MODEL_OPENCODE_FREE_LIMIT_RETRY', {
        retryAfter: formatRetryAfterWindow(retryAfterMs, locale),
      }),
      technicalCode: code,
    };
  }
  const reservePercent =
    typeof details?.reservePercent === 'number' &&
    Number.isInteger(details.reservePercent) &&
    details.reservePercent >= 1 &&
    details.reservePercent <= 99
      ? details.reservePercent
      : undefined;
  if (code === 'MODEL_QUOTA_BELOW_RESERVE' && reservePercent !== undefined) {
    return {
      code,
      message: t('errors.host.MODEL_QUOTA_BELOW_RESERVE_PERCENT', { reservePercent: String(reservePercent) }),
      technicalCode: code,
    };
  }

  if (code === 'MODEL_ENDPOINT_FAILED' && details?.reason === 'LOCAL_PROXY_UNREACHABLE') {
    return {
      code,
      message: t('errors.host.LOCAL_PROXY_UNREACHABLE'),
      technicalCode: code,
    };
  }

  if (code === 'REMOTE_PRIVILEGE_REQUIRED' && details?.reason === 'HOST_REMOTE_ELEVATION_DISABLED') {
    return {
      code,
      message: t('errors.host.HOST_REMOTE_ELEVATION_DISABLED'),
      technicalCode: code,
    };
  }

  if (code === 'MODEL_PROTOCOL_TIMEOUT') {
    const isTotal =
      details?.timeoutKind === 'total' ||
      (typeof details?.reason === 'string' && /\(total\s+\d+s\)/u.test(details.reason));
    if (isTotal) {
      return {
        code,
        message: t('errors.host.MODEL_PROTOCOL_TIMEOUT_TOTAL'),
        technicalCode: code,
      };
    }
  }

  if (code === 'MODEL_OUTPUT_TRUNCATED' && details?.outputLimit && typeof details.outputLimit === 'object') {
    const ol = details.outputLimit;
    const outputTokens =
      typeof ol.outputTokens === 'number' && Number.isSafeInteger(ol.outputTokens) && ol.outputTokens > 0
        ? ol.outputTokens
        : undefined;
    const reasoningTokens =
      typeof ol.reasoningTokens === 'number' &&
      Number.isSafeInteger(ol.reasoningTokens) &&
      ol.reasoningTokens >= 0 &&
      (outputTokens === undefined || ol.reasoningTokens <= outputTokens)
        ? ol.reasoningTokens
        : undefined;
    const reasoningDominated =
      ol.reasoningDominated === true ||
      (outputTokens !== undefined && reasoningTokens !== undefined && reasoningTokens / outputTokens >= 0.9);
    if (reasoningDominated) {
      if (outputTokens !== undefined && reasoningTokens !== undefined) {
        return {
          code,
          message: t('errors.host.MODEL_OUTPUT_TRUNCATED_REASONING_TOKENS', {
            outputTokens: String(outputTokens),
            reasoningTokens: String(reasoningTokens),
          }),
          technicalCode: code,
        };
      }
      return {
        code,
        message: t('errors.host.MODEL_OUTPUT_TRUNCATED_REASONING'),
        technicalCode: code,
      };
    }
  }

  if (code === 'EXECUTION_UNKNOWN') {
    const actionMode = options?.actionMode;
    const underlying = resolveWrappedUnknownCutoffCode(details);
    if (underlying === 'MODEL_TOOL_LOOP_DETECTED') {
      const tl = details?.toolLoop && typeof details.toolLoop === 'object' ? details.toolLoop : undefined;
      const count =
        tl && typeof tl.count === 'number' && Number.isFinite(tl.count) && tl.count > 0 ? Math.round(tl.count) : 0;
      const tool = tl ? resolveReadableToolLoopLabel(tl, locale) : undefined;
      if (tl && count > 0) {
        if (tl.kind === 'contract') {
          return {
            code,
            message: adaptExecutionUnknownMessage(
              tool
                ? t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONTRACT_NAMED', { tool, count: String(count) })
                : t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONTRACT', { count: String(count) }),
              t,
              actionMode,
            ),
            technicalCode: code,
          };
        }
        if (tl.kind === 'consecutive') {
          return {
            code,
            message: adaptExecutionUnknownMessage(
              tool
                ? t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONSECUTIVE_NAMED', { tool, count: String(count) })
                : t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_CONSECUTIVE', { count: String(count) }),
              t,
              actionMode,
            ),
            technicalCode: code,
          };
        }
        if (tl.kind === 'pingpong') {
          return {
            code,
            message: adaptExecutionUnknownMessage(
              t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_PINGPONG', { count: String(count) }),
              t,
              actionMode,
            ),
            technicalCode: code,
          };
        }
        if (tl.kind === 'rotation') {
          return {
            code,
            message: adaptExecutionUnknownMessage(
              t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP_ROTATION', { count: String(count) }),
              t,
              actionMode,
            ),
            technicalCode: code,
          };
        }
      }
      return {
        code,
        message: adaptExecutionUnknownMessage(t('errors.host.EXECUTION_UNKNOWN_TOOL_LOOP'), t, actionMode),
        technicalCode: code,
      };
    }
    if (underlying === 'MODEL_PROTOCOL_TIMEOUT') {
      return {
        code,
        message: adaptExecutionUnknownMessage(t('errors.host.EXECUTION_UNKNOWN_PROTOCOL_TIMEOUT'), t, actionMode),
        technicalCode: code,
      };
    }
    if (underlying === 'MODEL_TURN_STALL_TIMEOUT') {
      return {
        code,
        message: adaptExecutionUnknownMessage(t('errors.host.EXECUTION_UNKNOWN_TURN_STALL_TIMEOUT'), t, actionMode),
        technicalCode: code,
      };
    }
    if (underlying === 'MODEL_REPETITION_LOOP_DETECTED') {
      return {
        code,
        message: adaptExecutionUnknownMessage(t('errors.host.EXECUTION_UNKNOWN_REPETITION_LOOP'), t, actionMode),
        technicalCode: code,
      };
    }
    if (actionMode === 'schedule') {
      return {
        code,
        message: t('errors.host.EXECUTION_UNKNOWN_SCHEDULE'),
        technicalCode: code,
      };
    }
  }

  if (code === 'MODEL_CONTEXT_OVERFLOW' && details?.reason === 'CLAUDE_COMPACTION_THRASHING') {
    return {
      code,
      message: t('errors.host.MODEL_CONTEXT_OVERFLOW_COMPACTION_THRASHING'),
      technicalCode: code,
    };
  }

  if (code === 'MODEL_TOOL_LOOP_DETECTED' && details?.toolLoop && typeof details.toolLoop === 'object') {
    const tl = details.toolLoop;
    const count = typeof tl.count === 'number' && Number.isFinite(tl.count) && tl.count > 0 ? Math.round(tl.count) : 0;
    const explicitTool = resolveReadableToolLoopLabel(tl, locale, { allowRawToolName: false });
    if (count > 0) {
      if (tl.kind === 'consecutive') {
        return {
          code,
          message: explicitTool
            ? t('errors.host.MODEL_TOOL_LOOP_DETECTED_CONSECUTIVE_NAMED', {
                tool: explicitTool,
                count: String(count),
              })
            : t('errors.host.MODEL_TOOL_LOOP_DETECTED_CONSECUTIVE', { count: String(count) }),
          technicalCode: code,
        };
      }
      if (tl.kind === 'pingpong') {
        return {
          code,
          message: t('errors.host.MODEL_TOOL_LOOP_DETECTED_PINGPONG', { count: String(count) }),
          technicalCode: code,
        };
      }
      if (tl.kind === 'rotation') {
        return {
          code,
          message: t('errors.host.MODEL_TOOL_LOOP_DETECTED_ROTATION', { count: String(count) }),
          technicalCode: code,
        };
      }
      if (tl.kind === 'contract') {
        return {
          code,
          message: explicitTool
            ? t('errors.host.MODEL_TOOL_LOOP_DETECTED_CONTRACT_NAMED', {
                tool: explicitTool,
                count: String(count),
              })
            : t('errors.host.MODEL_TOOL_LOOP_DETECTED_CONTRACT', { count: String(count) }),
          technicalCode: code,
        };
      }
    }
  }

  if (code === 'MODEL_TOOL_DENIED') {
    const denialCode = resolveToolDenialCodeFromDetails(details);
    const denialKey = denialCode ? TOOL_DENIAL_CATALOG_KEYS[denialCode] : undefined;
    if (denialKey) {
      return {
        code,
        message: (t as (key: ErrorCatalogKey) => string)(denialKey),
        technicalCode: code,
      };
    }
  }

  const canonical = HOST_ERROR_ALIASES[code] ?? code;
  const exactKey = `errors.host.${canonical}` as ErrorCatalogKey;
  if (canonical && Object.hasOwn(enErrors, exactKey)) {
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

export const HOST_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]+$/u;

export interface InboxRunFailureFormattable {
  readonly kind: string;
  readonly title?: string;
  readonly summary?: string;
  readonly entity?: { readonly kind?: string };
  readonly payload?: Record<string, unknown>;
}

/**
 * Extracts a legacy group-chat member attribution prefix (`"<botName>: ..."`) from
 * `title`/`summary` when connecting to an older host that omitted `payload.botName`.
 */
function extractLegacyGroupBotPrefix(item: InboxRunFailureFormattable, rawError: string): string {
  const candidates = [item.title, item.summary];
  for (const text of candidates) {
    if (typeof text !== 'string') continue;
    const colonIdx = text.indexOf(': ');
    if (colonIdx <= 0 || colonIdx > 48) continue;
    const prefix = text.slice(0, colonIdx).trim();
    if (!prefix || HOST_ERROR_CODE_PATTERN.test(prefix)) continue;
    if (/^(?:Upstream|Model|Error|TypeError|Run|Flow|HTTP)\b/iu.test(prefix)) continue;
    const rest = text.slice(colonIdx + 2).trim();
    if (rest && (rest === rawError || rest.length > 0)) {
      return prefix;
    }
  }
  return '';
}

/**
 * Shared Unified Inbox failure copy formatter for `failed_bot_turn`, `failed_flow_run`,
 * and `switch_offer` items across Host, Desktop, and Mobile.
 * Returns `undefined` for guardrail items (`browserAuthRequired` / `unattendedBlocked`)
 * or items without a canonical HostError code so callers fall back to `item.title`/`summary`.
 */
export function formatInboxRunFailureMessage(
  item: InboxRunFailureFormattable,
  locale: SupportedLocale,
): string | undefined {
  if (item.kind !== 'failed_bot_turn' && item.kind !== 'failed_flow_run' && item.kind !== 'switch_offer') {
    return undefined;
  }
  const payload = item.payload;
  if (!payload || payload.browserAuthRequired || payload.unattendedBlocked) return undefined;

  const rawError = typeof payload.error === 'string' ? payload.error.trim() : '';
  const switchReason =
    item.kind === 'switch_offer' &&
    payload.switchOffer &&
    typeof payload.switchOffer === 'object' &&
    typeof (payload.switchOffer as { reason?: unknown }).reason === 'string'
      ? (payload.switchOffer as { reason: string }).reason.trim()
      : '';
  const code = HOST_ERROR_CODE_PATTERN.test(rawError)
    ? rawError
    : HOST_ERROR_CODE_PATTERN.test(switchReason)
      ? switchReason
      : '';
  if (!code) return undefined;

  const detail =
    payload.errorDetail && typeof payload.errorDetail === 'object'
      ? (payload.errorDetail as HostErrorDetails)
      : undefined;
  const formatted = formatHostError(code, locale, detail).message;
  if (item.entity?.kind === 'group') {
    const explicitBotName = typeof payload.botName === 'string' && payload.botName.trim() ? payload.botName.trim() : '';
    const botName = explicitBotName || extractLegacyGroupBotPrefix(item, rawError);
    if (botName) return `${botName}: ${formatted}`;
  }
  return formatted;
}
