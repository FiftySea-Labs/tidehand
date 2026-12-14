const OUTCOME_UNKNOWN_ERROR_CODES = new Set([
  'REMOTE_TIMEOUT',
  'RPC_TIMEOUT',
  'TIMEOUT',
  'REMOTE_DISCONNECTED',
  'HOST_OFFLINE',
  'NETWORK_ERROR',
  'CONNECTION_CLOSED',
]);

const OUTCOME_UNKNOWN_MESSAGE_RE =
  /\b(?:remote_timeout|rpc_timeout|timed?\s*out|disconnect(?:ed)?|connection\s+closed|socket\s+closed|host\s+offline)\b/i;

/**
 * Classifies `schedules.runNow` errors whose delivery outcome on the host is uncertain
 * (e.g. remote RPC timeout or transport disconnect) so callers refresh host state and show
 * a neutral notice instead of a red error that encourages duplicate re-clicks.
 */
export function isRunNowOutcomeUnknownError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'string') {
    return OUTCOME_UNKNOWN_ERROR_CODES.has(error.trim().toUpperCase()) || OUTCOME_UNKNOWN_MESSAGE_RE.test(error);
  }
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof rec.code === 'string' && OUTCOME_UNKNOWN_ERROR_CODES.has(rec.code.trim().toUpperCase())) {
      return true;
    }
    if (typeof rec.message === 'string' && OUTCOME_UNKNOWN_MESSAGE_RE.test(rec.message)) {
      return true;
    }
    if (rec.cause && rec.cause !== error) {
      return isRunNowOutcomeUnknownError(rec.cause);
    }
  }
  return false;
}
