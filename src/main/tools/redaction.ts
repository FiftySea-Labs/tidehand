import { normalizeToolCallInput } from '../../shared/tool-call-args';
import type { Data } from '../../shared/host';
import { redactOutboundText, redactValue } from '../diagnostics/redact';
import { sanitizeLoneSurrogates } from '../../shared/json-surrogate-sanitizer';

const MAX_STEP_PREVIEW_CHARS = 4_096;
const MAX_STEP_SUMMARY_CHARS = 400;
const MAX_SCRIPT_SUMMARY_CHARS = 140;
const MAX_URL_SUMMARY_CHARS = 180;
const TOOL_CALL_WRAPPER = 'tool_call';
const META_TOOL_CALL_WRAPPER = 'meta.tool_call';
const FLOW_TOOL_WRAPPER = 'invoke_flow_tool';
const WRAPPER_TOOL_NAMES = new Set([TOOL_CALL_WRAPPER, META_TOOL_CALL_WRAPPER, FLOW_TOOL_WRAPPER]);

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObjectString(raw: unknown): Data | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface UnwrapDeferredToolOptions {
  /** Optional fallback resolver when `invoke_flow_tool` omits `toolName` and binds via `stepId`. */
  resolveFlowStepToolName?: (stepId: string) => string | undefined;
}

export interface UnwrappedDeferredToolCall {
  readonly effectiveName: string;
  readonly effectiveInput: Data;
  readonly isWrapper: boolean;
  readonly malformedArguments?: boolean;
}

// Match host dispatch for executable requests. Diagnostic callers retain
// the original wrapper, including string arguments, via unwrapDeferredToolCall.
export function unwrapExecutableToolCall(
  name: string,
  input: Data,
  options?: UnwrapDeferredToolOptions,
): UnwrappedDeferredToolCall {
  const outer = name.trim();
  const normalized =
    outer === TOOL_CALL_WRAPPER || outer === META_TOOL_CALL_WRAPPER ? (normalizeToolCallInput(input) as Data) : input;
  return unwrapDeferredToolCall(name, normalized, options);
}

/**
 * Unwraps deferred `tool_call` and `invoke_flow_tool` wrappers into their logical
 * target tool name and input payload. Guards against self/cross-wrapper loops and
 * preserves malformed payloads (e.g. non-object `arguments`) for validation/debugging.
 */
export function unwrapDeferredToolCall(
  name: string,
  input: Data,
  options?: UnwrapDeferredToolOptions,
): UnwrappedDeferredToolCall {
  const trimmed = name.trim();
  const wrapperKind =
    trimmed === TOOL_CALL_WRAPPER || trimmed === META_TOOL_CALL_WRAPPER
      ? TOOL_CALL_WRAPPER
      : trimmed === FLOW_TOOL_WRAPPER
        ? FLOW_TOOL_WRAPPER
        : undefined;
  if (!wrapperKind) {
    return { effectiveName: name, effectiveInput: input, isWrapper: false };
  }

  let rawInnerName: unknown;
  if (wrapperKind === TOOL_CALL_WRAPPER) {
    rawInnerName =
      typeof input.name === 'string' && input.name.trim()
        ? input.name
        : typeof input.tool === 'string' && input.tool.trim()
          ? input.tool
          : undefined;
  } else {
    rawInnerName =
      typeof input.toolName === 'string' && input.toolName.trim()
        ? input.toolName
        : typeof input.stepId === 'string' && input.stepId.trim()
          ? options?.resolveFlowStepToolName?.(input.stepId.trim())
          : undefined;
  }

  if (typeof rawInnerName !== 'string' || !rawInnerName.trim()) {
    return { effectiveName: name, effectiveInput: input, isWrapper: true };
  }
  const innerName = rawInnerName.trim();
  // Guard against self-wrapping or cross-wrapper nesting (`tool_call` <-> `invoke_flow_tool`).
  if (WRAPPER_TOOL_NAMES.has(innerName)) {
    return { effectiveName: name, effectiveInput: input, isWrapper: true };
  }

  if (wrapperKind === TOOL_CALL_WRAPPER) {
    if (isPlainRecord(input.arguments)) {
      return { effectiveName: innerName, effectiveInput: input.arguments, isWrapper: true };
    }
    if (isPlainRecord(input.args)) {
      return { effectiveName: innerName, effectiveInput: input.args, isWrapper: true };
    }
    if (input.arguments === undefined && input.args === undefined) {
      const hasUnexpectedSiblingKeys = Object.keys(input).some(
        (key) => key !== 'name' && key !== 'tool' && key !== 'arguments' && key !== 'args',
      );
      if (!hasUnexpectedSiblingKeys) {
        return { effectiveName: innerName, effectiveInput: {}, isWrapper: true };
      }
    }
    return {
      effectiveName: innerName,
      effectiveInput: input,
      isWrapper: true,
      malformedArguments: input.arguments !== undefined || input.args !== undefined,
    };
  }

  // `invoke_flow_tool` supports `arguments` (object or JSON object string), `null` arguments, `input` alias, or flattened top-level params.
  if (isPlainRecord(input.arguments)) {
    return { effectiveName: innerName, effectiveInput: input.arguments, isWrapper: true };
  }
  const parsedFlowArguments = parseJsonObjectString(input.arguments);
  if (parsedFlowArguments) {
    return { effectiveName: innerName, effectiveInput: parsedFlowArguments, isWrapper: true };
  }
  if (input.arguments === null) {
    return { effectiveName: innerName, effectiveInput: {}, isWrapper: true };
  }
  if (input.arguments === undefined) {
    const { stepId: _s, toolName: _t, arguments: _a, input: aliasInput, ...flattened } = input;
    const flattenedKeys = Object.keys(flattened);
    if (flattenedKeys.length === 1 && flattenedKeys[0] === 'args' && aliasInput === undefined) {
      const parsedFlowArgs = parseJsonObjectString(flattened.args);
      if (parsedFlowArgs) {
        return { effectiveName: innerName, effectiveInput: parsedFlowArgs, isWrapper: true };
      }
    }
    if (isPlainRecord(aliasInput) && flattenedKeys.length === 0) {
      return { effectiveName: innerName, effectiveInput: aliasInput, isWrapper: true };
    }
    if (aliasInput === undefined) {
      return { effectiveName: innerName, effectiveInput: flattenedKeys.length > 0 ? flattened : {}, isWrapper: true };
    }
    return { effectiveName: innerName, effectiveInput: { input: aliasInput, ...flattened }, isWrapper: true };
  }
  return { effectiveName: innerName, effectiveInput: input, isWrapper: true, malformedArguments: true };
}

/**
 * Unwraps deferred `tool_call` and `invoke_flow_tool` argument wrappers
 * so step summaries and previews display the underlying tool arguments directly.
 */
export function unwrapDeferredToolInput(
  name: string,
  input: Data,
  options?: UnwrapDeferredToolOptions,
): { effectiveName: string; effectiveInput: Data } {
  const { effectiveName, effectiveInput } = unwrapDeferredToolCall(name, input, options);
  return { effectiveName, effectiveInput };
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
  const redacted = redactOutboundText(summary);
  const bounded =
    redacted.length > MAX_STEP_SUMMARY_CHARS
      ? `${sanitizeLoneSurrogates(redacted.slice(0, MAX_STEP_SUMMARY_CHARS))}…`
      : sanitizeLoneSurrogates(redacted);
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
  if ((effectiveName === 'run_shell' || effectiveName === 'ssh_exec') && typeof effectiveInput.command === 'string') {
    return clipSingleLineSummary(effectiveInput.command, MAX_SCRIPT_SUMMARY_CHARS);
  }
  if (
    (effectiveName === 'schedule_create' ||
      effectiveName === 'create_bot' ||
      effectiveName === 'create_skill' ||
      effectiveName === 'create_flow' ||
      effectiveName === 'update_flow') &&
    typeof effectiveInput.name === 'string'
  ) {
    return clipSingleLineSummary(effectiveInput.name, MAX_SCRIPT_SUMMARY_CHARS);
  }
  if (effectiveName === 'ask_user' && typeof effectiveInput.question === 'string') {
    return clipSingleLineSummary(effectiveInput.question, MAX_SCRIPT_SUMMARY_CHARS);
  }
  if (effectiveName === 'delegate_to_bot' || effectiveName === 'invoke_bot') {
    const label =
      typeof effectiveInput.targetBotName === 'string' && effectiveInput.targetBotName.trim()
        ? effectiveInput.targetBotName
        : typeof effectiveInput.instruction === 'string' && effectiveInput.instruction.trim()
          ? effectiveInput.instruction
          : typeof effectiveInput.message === 'string' && effectiveInput.message.trim()
            ? effectiveInput.message
            : undefined;
    if (label) return clipSingleLineSummary(label, MAX_SCRIPT_SUMMARY_CHARS);
  }
  if (effectiveName === 'run_subagent') {
    if (Array.isArray(effectiveInput.tasks) && effectiveInput.tasks.length > 0) {
      const roles = effectiveInput.tasks
        .map((item) =>
          item && typeof item === 'object'
            ? typeof (item as Record<string, unknown>).role === 'string'
              ? ((item as Record<string, unknown>).role as string).trim()
              : typeof (item as Record<string, unknown>).preset === 'string'
                ? ((item as Record<string, unknown>).preset as string).trim()
                : ''
            : '',
        )
        .filter(Boolean)
        .slice(0, 3);
      if (roles.length > 0) return clipSingleLineSummary(roles.join(', '), MAX_SCRIPT_SUMMARY_CHARS);
      return `${effectiveInput.tasks.length} subagents`;
    }
    const role =
      typeof effectiveInput.role === 'string' && effectiveInput.role.trim()
        ? effectiveInput.role
        : typeof effectiveInput.preset === 'string' && effectiveInput.preset.trim()
          ? effectiveInput.preset
          : undefined;
    if (role) return clipSingleLineSummary(role, MAX_SCRIPT_SUMMARY_CHARS);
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
