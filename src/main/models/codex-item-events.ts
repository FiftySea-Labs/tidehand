import type { Data } from '../../shared/host';
import type { OutputLimitDetails } from '../../shared/models/output-limit';
import { redactText } from '../diagnostics/redact';
import { classifyNativeToolEffect, type RuntimeObservationEvent } from './runtime-events';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  isRefusedSessionMessage,
  RunError,
} from './types';

const MAX_NATIVE_TOOL_OUTPUT_CHARS = 32_000;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function record(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : {};
}

function clipText(value: string): string {
  return value.length > MAX_NATIVE_TOOL_OUTPUT_CHARS ? value.slice(0, MAX_NATIVE_TOOL_OUTPUT_CHARS) : value;
}

function summarizeFileChanges(rawChanges: unknown): string[] {
  if (!Array.isArray(rawChanges)) return [];
  const paths: string[] = [];
  for (const entry of rawChanges.slice(0, 16)) {
    if (typeof entry === 'string' && entry) {
      paths.push(entry);
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const path = str(rec.path) ?? str(rec.filePath) ?? str(rec.file);
      if (path) paths.push(path);
    }
  }
  return paths;
}

/**
 * Returns true when a Codex `turn/completed` error payload represents an upstream
 * `max_output_tokens` truncation (matching both OpenAI Responses API and compat bridge).
 */
export function isCodexOutputLimitError(errDetail: string | undefined, codexErrorInfo: string | undefined): boolean {
  if (codexErrorInfo === 'maxOutputTokens' || codexErrorInfo === 'max_output_tokens') return true;
  if (!errDetail) return false;
  const trimmed = errDetail.trim();
  return (
    trimmed === 'Incomplete response returned, reason: max_output_tokens' ||
    /\bincomplete response returned\b.*\bmax_output_tokens\b/iu.test(trimmed)
  );
}

/**
 * Translates a Codex `item/started` or `item/completed` notification payload into a
 * normalized `RuntimeObservationEvent`, ignoring message/reasoning items and TideHand's
 * own dynamic/MCP bridge tool calls so host-bridged tools are never double-counted.
 */
const CODEX_NON_ARCHIVING_ITEM_TYPES = new Set([
  'agentMessage',
  'reasoning',
  'userMessage',
  'dynamicToolCall',
  'dynamic_tool_call',
  'contextCompaction',
  'context_compaction',
  'compaction',
]);

/**
 * Returns `true` for Codex `item/started` types that must NOT trigger interim narration
 * archiving (non-tool messages, context compaction, and dynamic tool calls whose full
 * tool name & arguments arrive via `item/tool/call`).
 */
export function isCodexNonArchivingItemType(itemType: string | undefined): boolean {
  return Boolean(itemType && CODEX_NON_ARCHIVING_ITEM_TYPES.has(itemType));
}

export function extractCodexItemObservationEvent(
  method: 'item/started' | 'item/completed',
  params: Data,
  options?: {
    readonly tidehandMcpServerNames?: ReadonlySet<string>;
  },
): RuntimeObservationEvent | undefined {
  const rawItem = record(params.item);
  const itemType = str(rawItem.type);
  if (!itemType) return undefined;

  if (itemType === 'agentMessage' || itemType === 'reasoning' || itemType === 'userMessage') {
    return undefined;
  }

  // Dynamic tool calls are routed directly through `input.callTool` in `codex.ts`.
  if (itemType === 'dynamicToolCall' || itemType === 'dynamic_tool_call') {
    return undefined;
  }

  if (itemType === 'contextCompaction' || itemType === 'context_compaction' || itemType === 'compaction') {
    return {
      kind: 'compaction',
      phase: method === 'item/started' ? 'start' : 'end',
    };
  }

  const callId = str(rawItem.id) ?? str(params.itemId);
  if (!callId) return undefined;

  if (itemType === 'mcpToolCall' || itemType === 'mcp_tool_call') {
    const server = str(rawItem.server) ?? '';
    const tool = str(rawItem.tool) ?? str(rawItem.name) ?? 'mcp';
    const isBridged =
      server === 'tidehand' || server.startsWith('tidehand_') || Boolean(options?.tidehandMcpServerNames?.has(server));
    const toolName = server ? `codex:mcp:${server}/${tool}` : `codex:mcp:${tool}`;
    if (method === 'item/started') {
      return {
        kind: 'native_tool_start',
        callId,
        toolName,
        input: record(rawItem.arguments ?? rawItem.input),
        effectClass: classifyNativeToolEffect('codex', toolName),
        ...(isBridged ? { isBridged: true } : {}),
      };
    }
    const rawResult = rawItem.result ?? rawItem.output ?? rawItem.error;
    const isError = rawItem.status === 'failed' || rawItem.error != null;
    return {
      kind: 'native_tool_end',
      callId,
      toolName,
      output: typeof rawResult === 'string' ? clipText(rawResult) : rawResult,
      isError,
      ...(isBridged ? { isBridged: true } : {}),
    };
  }

  const toolName = `codex:${itemType}`;
  if (method === 'item/started') {
    let input: Data = {};
    if (itemType === 'commandExecution' || itemType === 'command_execution') {
      input = {
        ...(rawItem.command !== undefined ? { command: rawItem.command } : {}),
        ...(str(rawItem.cwd) ? { cwd: str(rawItem.cwd) } : {}),
      };
    } else if (itemType === 'fileChange' || itemType === 'file_change') {
      input = { changes: summarizeFileChanges(rawItem.changes) };
    } else if (itemType === 'webSearch' || itemType === 'web_search') {
      input = { ...(str(rawItem.query) ? { query: str(rawItem.query) } : {}) };
    }
    return {
      kind: 'native_tool_start',
      callId,
      toolName,
      input,
      effectClass: classifyNativeToolEffect('codex', itemType),
    };
  }

  const exitCode = typeof rawItem.exitCode === 'number' ? rawItem.exitCode : undefined;
  const isError =
    rawItem.status === 'failed' ||
    rawItem.status === 'declined' ||
    rawItem.error != null ||
    (exitCode !== undefined && exitCode !== 0);
  const rawOutput =
    str(rawItem.aggregatedOutput) ??
    str(rawItem.output) ??
    str(rawItem.stderr) ??
    str(rawItem.error) ??
    (rawItem.result !== undefined ? rawItem.result : undefined);
  return {
    kind: 'native_tool_end',
    callId,
    toolName,
    output: typeof rawOutput === 'string' ? clipText(rawOutput) : rawOutput,
    isError,
  };
}

export function classifyCodexTurnFailure(params: {
  turn: unknown;
  codexLast?: { outputTokens: number; reasoningTokens: number };
  onOutputLimit?: (details?: OutputLimitDetails) => void;
}): RunError {
  const turnRec = record(params.turn);
  const turnErr = record(turnRec.error);
  const codexErrorInfo = str(turnErr.codexErrorInfo) ?? str(record(turnErr.codexErrorInfo).type);
  const errDetail = str(turnErr.message) ?? str(turnErr.code) ?? str(turnRec.error);
  const isCodexWindowExceeded =
    codexErrorInfo === 'contextWindowExceeded' ||
    (errDetail !== undefined && /\bran out of room in the model'?s context window\b/iu.test(errDetail));
  if (isCodexWindowExceeded || isContextOverflowErrorMessage(errDetail)) {
    return new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
      reason: 'CONTEXT_LENGTH_EXCEEDED',
      ...(codexErrorInfo ? { codexErrorInfo } : {}),
      ...(errDetail ? { protocolMessage: redactText(errDetail, { maxLength: 512 }) } : {}),
    });
  }
  if (isCodexOutputLimitError(errDetail, codexErrorInfo)) {
    const totalOut = params.codexLast ? params.codexLast.outputTokens + params.codexLast.reasoningTokens : 0;
    const outputLimit: OutputLimitDetails | undefined =
      totalOut > 0
        ? {
            outputTokens: totalOut,
            ...(params.codexLast!.reasoningTokens > 0 ? { reasoningTokens: params.codexLast!.reasoningTokens } : {}),
            ...(params.codexLast!.reasoningTokens > 0 && params.codexLast!.outputTokens === 0
              ? { reasoningDominated: true }
              : {}),
          }
        : undefined;
    params.onOutputLimit?.(outputLimit);
    return new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
      reason: 'MAX_OUTPUT_TOKENS',
      ...(outputLimit ? { outputLimit } : {}),
      ...(errDetail ? { protocolMessage: redactText(errDetail, { maxLength: 512 }) } : {}),
    });
  }
  if (isContentFilteredErrorMessage(errDetail) || isContentFilteredErrorMessage(codexErrorInfo)) {
    const detailText = errDetail ?? codexErrorInfo;
    return new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
      reason: 'CONTENT_FILTERED',
      ...(detailText ? { protocolMessage: redactText(detailText, { maxLength: 512 }) } : {}),
    });
  }
  if (isRefusedSessionMessage(errDetail)) {
    return new RunError('MODEL_SESSION_REFUSED', 'unexecuted', true);
  }
  return new RunError('MODEL_PROVIDER_FAILED', 'failed');
}
