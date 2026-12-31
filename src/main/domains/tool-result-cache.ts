import { isProtectedMemoryOutput, isProjectMemoryResult } from '../tools/project-memory-privacy';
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
  'startBlock',
  'returnedBlocks',
  'totalBlocks',
  'startSlide',
  'endSlide',
  'totalSlides',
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
  'docs_read_docx',
  'docs_read_pptx',
  'docs_read_epub',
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

const MAX_DESCRIBED_TOOL_SUMMARIES = 12;
const MAX_DESCRIBED_TOOL_SUMMARY_CHARS = 2_500;

function resolveLocalSchemaRef(root: Data, shape: unknown): Data | undefined {
  let current: unknown = shape;
  const seen = new Set<string>();
  for (let hops = 0; hops < 8; hops += 1) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    const rec = current as Data;
    if (typeof rec.$ref !== 'string' || !rec.$ref.startsWith('#/') || seen.has(rec.$ref)) return rec;
    seen.add(rec.$ref);
    const segments = rec.$ref
      .slice(2)
      .split('/')
      .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
    let next: unknown = root;
    for (const seg of segments) {
      if (!next || typeof next !== 'object' || Array.isArray(next)) {
        next = undefined;
        break;
      }
      next = (next as Data)[seg];
    }
    current = next;
  }
  return undefined;
}

function extractUnionVariantSummaries(propSchema: Data, root: Data): Data[] | undefined {
  const resolvedProp = resolveLocalSchemaRef(root, propSchema) ?? propSchema;
  const branches = Array.isArray(resolvedProp.anyOf)
    ? resolvedProp.anyOf
    : Array.isArray(resolvedProp.oneOf)
      ? resolvedProp.oneOf
      : undefined;
  if (!branches || branches.length === 0) return undefined;
  const summaries: Data[] = [];
  for (const rawBranch of branches.slice(0, 4)) {
    const branch = resolveLocalSchemaRef(root, rawBranch);
    if (!branch) continue;
    const props =
      branch.properties && typeof branch.properties === 'object' && !Array.isArray(branch.properties)
        ? (branch.properties as Data)
        : undefined;
    if (!props) continue;
    let discriminator: string | undefined;
    for (const [k, v] of Object.entries(props)) {
      const pv = resolveLocalSchemaRef(root, v);
      if (!pv) continue;
      if (Object.hasOwn(pv, 'const')) {
        discriminator = `${k}=${String(pv.const)}`;
        break;
      }
      if (Array.isArray(pv.enum) && pv.enum.length === 1) {
        discriminator = `${k}=${String(pv.enum[0])}`;
        break;
      }
    }
    const required = Array.isArray(branch.required)
      ? branch.required.filter((k): k is string => typeof k === 'string').slice(0, 8)
      : [];
    const keys = Object.keys(props).slice(0, 12);
    summaries.push({
      ...(discriminator ? { match: discriminator } : {}),
      ...(required.length > 0 ? { required } : {}),
      keys,
    });
  }
  return summaries.length > 0 ? summaries : undefined;
}

/**
 * Extracts a compact per-tool property summary when a batched `tool_describe` call
 * exceeds the inline spillover budget, so later tools remain visible without guessing.
 */
function summarizeDescribedTools(result: unknown): Data[] | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const rawTools = (result as Data).tools;
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const out: Data[] = [];
  let chars = 2;
  for (const item of rawTools.slice(0, MAX_DESCRIBED_TOOL_SUMMARIES)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const tool = item as Data;
    if (typeof tool.name !== 'string' || !tool.name) continue;
    const schema =
      tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
        ? (tool.inputSchema as Data)
        : undefined;
    const required = Array.isArray(schema?.required)
      ? schema.required.filter((k): k is string => typeof k === 'string').slice(0, 12)
      : [];
    const props =
      schema?.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Data)
        : undefined;
    const keys = props ? Object.keys(props).slice(0, 16) : [];
    const nestedVariants: Record<string, Data[]> = {};
    if (schema) {
      const rootVariants = extractUnionVariantSummaries(schema, schema);
      if (rootVariants) nestedVariants.$root = rootVariants;
    }
    if (props && schema) {
      for (const [propName, propVal] of Object.entries(props).slice(0, 4)) {
        if (!propVal || typeof propVal !== 'object' || Array.isArray(propVal)) continue;
        const variants = extractUnionVariantSummaries(propVal as Data, schema);
        if (variants) nestedVariants[propName] = variants;
      }
    }
    const entry: Data = {
      name: tool.name,
      ...(required.length > 0 ? { required } : {}),
      ...(keys.length > 0 ? { keys } : {}),
      ...(Object.keys(nestedVariants).length > 0 ? { variants: nestedVariants } : {}),
    };
    const serializedLen = JSON.stringify(entry).length + 1;
    if (chars + serializedLen > MAX_DESCRIBED_TOOL_SUMMARY_CHARS && out.length > 0) break;
    out.push(entry);
    chars += serializedLen;
  }
  return out.length > 0 ? out : undefined;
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
    if (isProtectedMemoryOutput(toolName, fullText)) throw new HostError('TOOL_RESULT_UNAVAILABLE');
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
    if (isProjectMemoryResult(result)) return result;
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

    const describedTools = toolName === 'tool_describe' ? summarizeDescribedTools(result) : undefined;
    const preview = fullText.slice(0, OVERFLOW_PREVIEW_CHARS);
    const totalChars = fullText.length;
    const extraDescribeHint =
      toolName === 'tool_describe'
        ? ' Or call tool_describe with a single tool name to inspect its full schema without truncation.'
        : '';
    return {
      ...meta,
      ...(describedTools ? { describedTools } : {}),
      overflowTruncated: true,
      resultId,
      toolName,
      totalChars,
      preview,
      nextOffset: preview.length,
      hint: `Output (${totalChars} chars) exceeded the inline budget and was cached. Call read_tool_result({ resultId: "${resultId}", offset: ${preview.length}, maxChars: 12000 }) via tool_call to read more.${extraDescribeHint}`,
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
    if (!entry || isProtectedMemoryOutput(entry.toolName, entry.text)) {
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
