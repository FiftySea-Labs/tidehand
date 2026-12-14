export type ImageFailureKind = 'transport' | 'permanent';

const PERMANENT_ERROR_CODE_SET = new Set([
  'NOT_FOUND',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'ENOENT',
  'ACL_DENIED',
  'REMOTE_ACTION_NOT_ALLOWED',
  'INVALID_IMAGE',
  'UNSUPPORTED_FORMAT',
  'PAYLOAD_TOO_LARGE',
]);

const PERMANENT_MESSAGE_RE =
  /\b(400|401|403|404|410|415|not\s*found|forbidden|enoent|unsupported\s+format|invalid\s+image|corrupt)\b/i;

/**
 * Classifies an image fetch/decode failure into `'permanent'` (e.g. HTTP 404/403,
 * missing workspace file, ACL denied) vs `'transport'` (offline, timeout, reset,
 * transient gateway failure) so reconnect auto-retry never loops on permanent errors.
 */
export function classifyImageError(err: unknown): ImageFailureKind {
  if (!err) return 'transport';
  if (typeof err === 'string') {
    return PERMANENT_MESSAGE_RE.test(err) ? 'permanent' : 'transport';
  }
  if (typeof err === 'object') {
    const record = err as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      message?: unknown;
      error?: unknown;
    };
    const status =
      typeof record.status === 'number'
        ? record.status
        : typeof record.statusCode === 'number'
          ? record.statusCode
          : undefined;
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return 'permanent';
    }
    const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
    if (code && PERMANENT_ERROR_CODE_SET.has(code)) {
      return 'permanent';
    }
    const message =
      typeof record.message === 'string' ? record.message : typeof record.error === 'string' ? record.error : '';
    if (message && PERMANENT_MESSAGE_RE.test(message)) {
      return 'permanent';
    }
  }
  return 'transport';
}

/**
 * Decides whether a failed image should automatically increment its retry nonce
 * when the host transitions back to `online`.
 */
export function shouldAutoRetryImageOnReconnect(params: {
  failed: boolean;
  failureKind: ImageFailureKind | null;
  autoRetryCount: number;
  maxAutoRetries?: number;
  prevOnlineEpoch: number;
  nextOnlineEpoch: number;
}): boolean {
  const maxAutoRetries = params.maxAutoRetries ?? 2;
  if (!params.failed) return false;
  if (params.failureKind !== 'transport') return false;
  if (params.nextOnlineEpoch <= params.prevOnlineEpoch) return false;
  return params.autoRetryCount < maxAutoRetries;
}
