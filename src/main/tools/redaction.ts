import type { Data } from '../../shared/host';
import { redactOutboundText, redactValue } from '../diagnostics/redact';

const MAX_STEP_PREVIEW_CHARS = 4_096;

export function redactSummary(input: Data): string | undefined {
  const summary = JSON.stringify(input, (key, value) =>
    /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '…' : value,
  );
  return summary === '{}' ? undefined : summary.slice(0, 400);
}

/**
 * Produces a bounded, secret-redacted JSON preview of tool arguments for run inspection.
 */
export function buildRedactedInputPreview(input: Data | undefined): string | undefined {
  if (!input || Object.keys(input).length === 0) return undefined;
  try {
    const cleaned = redactValue(input, { maxLength: MAX_STEP_PREVIEW_CHARS });
    const serialized = JSON.stringify(cleaned, null, 2);
    if (!serialized || serialized === '{}') return undefined;
    const redacted = redactOutboundText(serialized);
    return redacted.length > MAX_STEP_PREVIEW_CHARS ? `${redacted.slice(0, MAX_STEP_PREVIEW_CHARS)}…` : redacted;
  } catch {
    return undefined;
  }
}

/**
 * Produces a bounded, secret-redacted preview and byte size metadata for a tool output.
 */
export function buildRedactedOutputPreview(
  rawResult: unknown,
  spilled = false,
): { outputPreview?: string; outputBytes?: number; outputTruncated?: boolean } {
  if (rawResult === undefined || rawResult === null) return {};
  try {
    if (typeof rawResult === 'string') {
      if (!rawResult) return {};
      const outputBytes = Buffer.byteLength(rawResult, 'utf8');
      const bounded =
        rawResult.length > MAX_STEP_PREVIEW_CHARS * 2 ? rawResult.slice(0, MAX_STEP_PREVIEW_CHARS * 2) : rawResult;
      const cleanedText = redactOutboundText(bounded);
      const truncated =
        rawResult.length > MAX_STEP_PREVIEW_CHARS || cleanedText.length > MAX_STEP_PREVIEW_CHARS || spilled;
      const outputPreview =
        cleanedText.length > MAX_STEP_PREVIEW_CHARS ? `${cleanedText.slice(0, MAX_STEP_PREVIEW_CHARS)}…` : cleanedText;
      return {
        outputPreview,
        outputBytes,
        ...(truncated ? { outputTruncated: true } : {}),
      };
    }

    const compactRaw = JSON.stringify(rawResult);
    if (!compactRaw) return {};
    const outputBytes = Buffer.byteLength(compactRaw, 'utf8');
    const cleanedText = redactOutboundText(
      JSON.stringify(redactValue(rawResult, { maxLength: MAX_STEP_PREVIEW_CHARS }), null, 2),
    );
    const truncated =
      compactRaw.length > MAX_STEP_PREVIEW_CHARS || cleanedText.length > MAX_STEP_PREVIEW_CHARS || spilled;
    const outputPreview =
      cleanedText.length > MAX_STEP_PREVIEW_CHARS ? `${cleanedText.slice(0, MAX_STEP_PREVIEW_CHARS)}…` : cleanedText;
    return {
      outputPreview,
      outputBytes,
      ...(truncated ? { outputTruncated: true } : {}),
    };
  } catch {
    return {};
  }
}
