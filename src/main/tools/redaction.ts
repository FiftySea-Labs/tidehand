import type { Data } from '../../shared/host';
import { redactOutboundText, redactValue } from '../diagnostics/redact';
import { sanitizeLoneSurrogates } from '../../shared/json-surrogate-sanitizer';

const MAX_STEP_PREVIEW_CHARS = 4_096;
const MAX_STEP_SUMMARY_CHARS = 400;
const MAX_SCRIPT_SUMMARY_CHARS = 140;
const MAX_URL_SUMMARY_CHARS = 180;
const TOOL_CALL_WRAPPER = 'tool_call';
const FLOW_TOOL_WRAPPER = 'invoke_flow_tool';
const MAX_UNWRAP_DEPTH = 4;

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursively unwraps deferred `tool_call` and `invoke_flow_tool` argument wrappers
 * so step summaries and previews display the underlying tool arguments directly.
 * Preserves malformed payloads (e.g. stringified `arguments` or extra top-level keys)
 * so Run Detail still shows what failed validation.
 */
export function unwrapDeferredToolInput(
  name: string,
  input: Data,
  depth = 0,
): { effectiveName: string; effectiveInput: Data } {
  if (depth >= MAX_UNWRAP_DEPTH) {
    return { effectiveName: name, effectiveInput: input };
  }
  const innerNameKey = name === TOOL_CALL_WRAPPER ? 'name' : name === FLOW_TOOL_WRAPPER ? 'toolName' : undefined;
  if (!innerNameKey) {
    return { effectiveName: name, effectiveInput: input };
  }
  const rawInnerName = input[innerNameKey];
  if (typeof rawInnerName !== 'string' || !rawInnerName.trim()) {
    return { effectiveName: name, effectiveInput: input };
  }
  if (isPlainRecord(input.arguments)) {
    return unwrapDeferredToolInput(rawInnerName.trim(), input.arguments, depth + 1);
  }
  if (input.arguments === undefined) {
    const hasUnexpectedSiblingKeys = Object.keys(input).some((key) => key !== innerNameKey && key !== 'arguments');
    if (!hasUnexpectedSiblingKeys) {
      return unwrapDeferredToolInput(rawInnerName.trim(), {}, depth + 1);
    }
  }
  return { effectiveName: rawInnerName.trim(), effectiveInput: input };
}

function clipSingleLineSummary(raw: string, maxChars: number): string | undefined {
  const collapsed = redactOutboundText(raw).replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= maxChars) return sanitizeLoneSurrogates(collapsed);
  return `${sanitizeLoneSurrogates(collapsed.slice(0, maxChars))}…`;
}

export function redactSummary(input: Data): string | undefined {
  const summary = JSON.stringify(input, (key, value) =>
    /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '…' : value,
  );
  if (!summary || summary === '{}') return undefined;
  const bounded =
    summary.length > MAX_STEP_SUMMARY_CHARS
      ? `${sanitizeLoneSurrogates(summary.slice(0, MAX_STEP_SUMMARY_CHARS))}…`
      : sanitizeLoneSurrogates(summary);
  return bounded;
}

/**
 * Formats a concise, secret-redacted step summary after unwrapping deferred
 * `tool_call` / `invoke_flow_tool` wrappers, avoiding raw wrapper JSON in step rows.
 */
export function formatToolStepSummary(name: string, input: Data): string | undefined {
  const { effectiveName, effectiveInput } = unwrapDeferredToolInput(name, input);
  if (effectiveName === 'browser_run_script' && typeof effectiveInput.script === 'string') {
    return clipSingleLineSummary(effectiveInput.script, MAX_SCRIPT_SUMMARY_CHARS);
  }
  if (effectiveName === 'browser_evaluate' && typeof effectiveInput.expression === 'string') {
    return clipSingleLineSummary(effectiveInput.expression, MAX_SCRIPT_SUMMARY_CHARS);
  }
  if (
    (effectiveName === 'web_fetch' ||
      effectiveName === 'http_request' ||
      effectiveName === 'browser_open' ||
      effectiveName === 'browser_navigate') &&
    typeof effectiveInput.url === 'string'
  ) {
    return clipSingleLineSummary(effectiveInput.url, MAX_URL_SUMMARY_CHARS);
  }
  if (
    (effectiveName === 'read_file' || effectiveName === 'write_file' || effectiveName === 'edit_file') &&
    typeof effectiveInput.path === 'string'
  ) {
    return clipSingleLineSummary(effectiveInput.path, MAX_URL_SUMMARY_CHARS);
  }
  if (effectiveName === 'web_search' && typeof effectiveInput.query === 'string') {
    return clipSingleLineSummary(effectiveInput.query, MAX_SCRIPT_SUMMARY_CHARS);
  }
  return redactSummary(effectiveInput);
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
    return redacted.length > MAX_STEP_PREVIEW_CHARS
      ? `${sanitizeLoneSurrogates(redacted.slice(0, MAX_STEP_PREVIEW_CHARS))}…`
      : sanitizeLoneSurrogates(redacted);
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
        cleanedText.length > MAX_STEP_PREVIEW_CHARS
          ? `${sanitizeLoneSurrogates(cleanedText.slice(0, MAX_STEP_PREVIEW_CHARS))}…`
          : sanitizeLoneSurrogates(cleanedText);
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
      cleanedText.length > MAX_STEP_PREVIEW_CHARS
        ? `${sanitizeLoneSurrogates(cleanedText.slice(0, MAX_STEP_PREVIEW_CHARS))}…`
        : sanitizeLoneSurrogates(cleanedText);
    return {
      outputPreview,
      outputBytes,
      ...(truncated ? { outputTruncated: true } : {}),
    };
  } catch {
    return {};
  }
}
