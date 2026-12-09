import { HostError, type Run } from '../../shared/host';
import { redactText } from '../diagnostics/redact';

/**
 * Extracts a sanitized, bounded `RunErrorDetail` payload from a thrown run error
 * and its diagnostics metadata.
 */
export function buildRunErrorDetail(
  error: unknown,
  code: string,
  diag: { errRef: string; message?: string },
): Run['errorDetail'] {
  if (!(error instanceof HostError) || !error.details) {
    return { errRef: diag.errRef, reason: diag.message };
  }
  const rawReason =
    typeof error.details.reason === 'string' && error.details.reason.trim()
      ? redactText(error.details.reason.trim(), { maxLength: 256 })
      : undefined;
  const underlyingCode =
    typeof error.details.code === 'string' && error.details.code !== code ? error.details.code : undefined;
  const timeoutKind = typeof error.details.timeoutKind === 'string' ? error.details.timeoutKind : undefined;
  const timeoutMs = typeof error.details.timeoutMs === 'number' ? error.details.timeoutMs : undefined;
  const actualBytes = typeof error.details.actualBytes === 'number' ? error.details.actualBytes : undefined;
  const maxBytes = typeof error.details.maxBytes === 'number' ? error.details.maxBytes : undefined;
  const reason =
    rawReason ??
    (underlyingCode
      ? timeoutKind && timeoutMs
        ? `${underlyingCode} (${timeoutKind} ${Math.round(timeoutMs / 1000)}s)`
        : actualBytes !== undefined && maxBytes !== undefined
          ? `${underlyingCode} (${(actualBytes / (1024 * 1024)).toFixed(1)} MB > ${(maxBytes / (1024 * 1024)).toFixed(1)} MB)`
          : underlyingCode
      : undefined);
  const protocolCode = typeof error.details.protocolCode === 'number' ? error.details.protocolCode : undefined;
  const protocolMessage =
    typeof error.details.protocolMessage === 'string'
      ? redactText(error.details.protocolMessage, { maxLength: 512 })
      : undefined;
  const field = typeof error.details.field === 'string' ? error.details.field : undefined;
  const stderrTail = Array.isArray(error.details.stderrTail)
    ? error.details.stderrTail.filter((line): line is string => typeof line === 'string').slice(-5)
    : undefined;
  const rawCandidates = Array.isArray(error.details.candidates) ? error.details.candidates : undefined;
  const candidates = rawCandidates?.slice(0, 6).flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const candidateReason = typeof row.reason === 'string' ? row.reason : undefined;
    const connectionName = typeof row.connectionName === 'string' ? row.connectionName : undefined;
    const modelId = typeof row.modelId === 'string' ? row.modelId : undefined;
    return candidateReason || connectionName || modelId
      ? [
          {
            ...(connectionName ? { connectionName } : {}),
            ...(modelId ? { modelId } : {}),
            ...(candidateReason ? { reason: candidateReason } : {}),
          },
        ]
      : [];
  });
  const retryAttempts =
    typeof error.details.retryAttempts === 'number' && Number.isFinite(error.details.retryAttempts)
      ? error.details.retryAttempts
      : undefined;
  return {
    errRef: diag.errRef,
    ...(reason ? { reason } : {}),
    ...(protocolCode !== undefined ? { protocolCode } : {}),
    ...(protocolMessage ? { protocolMessage } : {}),
    ...(field ? { field } : {}),
    ...(stderrTail?.length ? { stderrTail } : {}),
    ...(candidates?.length ? { candidates } : {}),
    ...(retryAttempts !== undefined ? { retryAttempts } : {}),
  };
}
