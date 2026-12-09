import { z } from 'zod';
import { HostError, type Data } from '../../shared/host';
import { id } from './common';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

export const TOOL_RESULT_OVERFLOW_BYTES = 24_576;
const OVERFLOW_PREVIEW_CHARS = 6_000;
const MAX_CACHED_RESULTS_PER_RUN = 64;
const MAX_CACHED_RESULT_CHARS = 2_000_000;
const DEFAULT_READ_CHARS = 12_000;
const MAX_READ_CHARS = 24_000;

export const readToolResultSchema = z.strictObject({
  resultId: z.string().trim().min(1).max(120).describe('Overflow result ID returned by a previous tool call.'),
  offset: z.number().int().min(0).max(MAX_CACHED_RESULT_CHARS).optional().describe('Character offset (default 0).'),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(MAX_READ_CHARS)
    .optional()
    .describe('Max characters to return (default 12000, max 24000).'),
});

export const READ_TOOL_RESULT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_tool_result',
  domain: 'meta',
  description:
    'Read paginated slices from a large tool output that exceeded the inline context budget and was cached for this run.',
  guidance:
    'Use read_tool_result when a previous tool returned overflowTruncated=true with a resultId. Advance offset using nextOffset until hasMore is false.',
  searchAlias: 'read tool result overflow pagination cache large output',
  schema: readToolResultSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

interface CachedToolResult {
  resultId: string;
  toolName: string;
  text: string;
  createdAt: number;
}

const PRESERVED_META_KEYS = [
  'tabId',
  'profileName',
  'url',
  'finalUrl',
  'title',
  'revision',
  'signals',
  'secretTaintActive',
  'contentType',
  'status',
  'statusText',
  'method',
  'vaultInjected',
  'attachmentId',
  'ok',
  'cwd',
  'exitCode',
  'timedOut',
  'truncated',
  'path',
  'filePath',
  'startLine',
  'endLine',
  'totalLines',
  'matchCount',
  'activeSheet',
  'sheets',
  'sheetName',
  'totalRows',
  'offsetRow',
  'hasMore',
  'pageCount',
] as const;

const SPILL_ELIGIBLE_TOOLS = new Set([
  'browser_snapshot',
  'browser_read',
  'browser_console_network',
  'browser_evaluate',
  'browser_run_script',
  'web_fetch',
  'http_request',
  'web_search',
  'run_shell',
  'read_file',
  'search_files',
  'docs_inspect_pdf',
  'docs_read_sheet',
  'tool_describe',
]);

function isSpillEligibleTool(toolName: string, spillEligible?: boolean): boolean {
  if (typeof spillEligible === 'boolean') return spillEligible;
  return SPILL_ELIGIBLE_TOOLS.has(toolName) || toolName.startsWith('mcp_');
}

function serializeForSpill(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const record = result as Data;
    if (typeof record.tree === 'string' && Buffer.byteLength(record.tree, 'utf8') > TOOL_RESULT_OVERFLOW_BYTES * 0.7) {
      return record.tree;
    }
    if (typeof record.text === 'string' && Buffer.byteLength(record.text, 'utf8') > TOOL_RESULT_OVERFLOW_BYTES * 0.7) {
      return record.text;
    }
    if (typeof record.body === 'string' && Buffer.byteLength(record.body, 'utf8') > TOOL_RESULT_OVERFLOW_BYTES * 0.7) {
      return record.body;
    }
    if (
      typeof record.content === 'string' &&
      Buffer.byteLength(record.content, 'utf8') > TOOL_RESULT_OVERFLOW_BYTES * 0.7
    ) {
      return record.content;
    }
    const stdout = typeof record.stdout === 'string' ? record.stdout : '';
    const stderr = typeof record.stderr === 'string' ? record.stderr : '';
    if (stdout || stderr) {
      const combined = stdout && stderr ? `${stdout}\n--- stderr ---\n${stderr}` : stdout || stderr;
      if (Buffer.byteLength(combined, 'utf8') > TOOL_RESULT_OVERFLOW_BYTES * 0.7) {
        return combined;
      }
    }
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function isMcpImageContentItem(item: unknown): item is { type: 'image'; data: string; mimeType: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  return (
    record.type === 'image' &&
    typeof record.data === 'string' &&
    record.data.length > 0 &&
    typeof record.mimeType === 'string' &&
    record.mimeType.startsWith('image/')
  );
}

/**
 * Per-run bounded overflow cache preventing large browser snapshots, web fetches,
 * and external MCP payloads from blowing up model context windows while preserving
 * 100% lossless paginated inspection via `read_tool_result`.
 */
export function createToolResultCache() {
  const byRun = new Map<string, Map<string, CachedToolResult>>();

  function storeSpillEntry(runId: string, toolName: string, fullText: string): string {
    let bucket = byRun.get(runId);
    if (!bucket) {
      bucket = new Map();
      byRun.set(runId, bucket);
    }
    if (bucket.size >= MAX_CACHED_RESULTS_PER_RUN) {
      const oldest = bucket.keys().next().value;
      if (oldest) bucket.delete(oldest);
    }
    const resultId = `res_${id().slice(0, 10)}`;
    bucket.set(resultId, {
      resultId,
      toolName,
      text: fullText,
      createdAt: Date.now(),
    });
    return resultId;
  }

  function spillIfNeeded(runId: string, toolName: string, result: unknown, spillEligible?: boolean): unknown {
    if (!isSpillEligibleTool(toolName, spillEligible)) return result;
    if (result === null || result === undefined) return result;

    // Preserve structured MCP image content items (e.g. screenshots > 24 KiB base64) so
    // native multimodal bridges can forward them directly instead of destroying result.content.
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const record = result as Data;
      if (Array.isArray(record.content) && record.content.some(isMcpImageContentItem)) {
        const imageItems = record.content.filter(isMcpImageContentItem);
        const nonImageItems = record.content.filter((item) => !isMcpImageContentItem(item));
        let nonImageBytes = 0;
        try {
          nonImageBytes = Buffer.byteLength(JSON.stringify(nonImageItems), 'utf8');
        } catch {
          return result;
        }
        if (nonImageBytes <= TOOL_RESULT_OVERFLOW_BYTES) {
          return result;
        }
        const fullText = serializeForSpill(nonImageItems).slice(0, MAX_CACHED_RESULT_CHARS);
        const resultId = storeSpillEntry(runId, toolName, fullText);
        const preview = fullText.slice(0, OVERFLOW_PREVIEW_CHARS);
        const totalChars = fullText.length;
        return {
          ...record,
          content: [
            {
              type: 'text',
              text: `${preview}\n\n[Output (${totalChars} chars) exceeded the inline budget and was cached. Call read_tool_result({ resultId: "${resultId}", offset: ${preview.length}, maxChars: 12000 }) via tool_call to read more.]`,
            },
            ...imageItems,
          ],
        };
      }
    }

    let serialized: string;
    try {
      serialized = typeof result === 'string' ? result : JSON.stringify(result);
    } catch {
      return result;
    }
    if (Buffer.byteLength(serialized, 'utf8') <= TOOL_RESULT_OVERFLOW_BYTES) {
      return result;
    }

    const fullText = serializeForSpill(result).slice(0, MAX_CACHED_RESULT_CHARS);
    const resultId = storeSpillEntry(runId, toolName, fullText);

    const meta: Data = {};
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const record = result as Data;
      for (const key of PRESERVED_META_KEYS) {
        if (record[key] !== undefined) meta[key] = record[key];
      }
    }

    const preview = fullText.slice(0, OVERFLOW_PREVIEW_CHARS);
    const totalChars = fullText.length;
    return {
      ...meta,
      overflowTruncated: true,
      resultId,
      toolName,
      totalChars,
      preview,
      nextOffset: preview.length,
      hint: `Output (${totalChars} chars) exceeded the inline budget and was cached. Call read_tool_result({ resultId: "${resultId}", offset: ${preview.length}, maxChars: 12000 }) via tool_call to read more.`,
    };
  }

  function read(runId: string, rawInput: unknown): Data {
    const parsed = parseToolArguments(
      READ_TOOL_RESULT_SPEC.name,
      readToolResultSchema,
      rawInput,
      READ_TOOL_RESULT_SPEC.inputSchema,
    );
    const entry = byRun.get(runId)?.get(parsed.resultId);
    if (!entry) {
      throw new HostError('TOOL_RESULT_NOT_FOUND', {
        resultId: parsed.resultId,
        reason: 'Cached tool result not found or already expired for this run.',
      });
    }
    const totalChars = entry.text.length;
    const offset = Math.min(parsed.offset ?? 0, totalChars);
    const maxChars = parsed.maxChars ?? DEFAULT_READ_CHARS;
    const endOffset = Math.min(offset + maxChars, totalChars);
    const hasMore = endOffset < totalChars;
    return {
      resultId: entry.resultId,
      toolName: entry.toolName,
      content: entry.text.slice(offset, endOffset),
      offset,
      endOffset,
      totalChars,
      hasMore,
      ...(hasMore ? { nextOffset: endOffset } : {}),
    };
  }

  function cacheRawText(runId: string, toolName: string, rawText: string): { resultId: string } {
    const fullText = rawText.slice(0, MAX_CACHED_RESULT_CHARS);
    const resultId = storeSpillEntry(runId, toolName, fullText);
    return { resultId };
  }

  function clearRun(runId: string): void {
    byRun.delete(runId);
  }

  return {
    spillIfNeeded,
    cacheRawText,
    read,
    clearRun,
  };
}

export type ToolResultCache = ReturnType<typeof createToolResultCache>;
