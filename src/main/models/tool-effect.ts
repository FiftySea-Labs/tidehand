import type { Data, ToolDefinition } from '../../shared/host';
import { isReadOnlySafeMcpTool } from '../policy/tool-risk';

/**
 * Three-tier side-effect classification for tool invocations:
 * - `readonly`: strictly read-only inspection or query with zero external mutation.
 * - `ephemeral_ui`: transient browser DOM script evaluation; treated conservatively when
 *   in-flight during an interruption, but once completed it does not taint subsequent
 *   model-side timeouts as unverified external persistent writes.
 * - `external_mutation`: persistent writes, shell execution, mutating HTTP requests, or
 *   any unknown/undeclared tool (strict fail-closed default).
 */
export type ToolEffectClass = 'readonly' | 'ephemeral_ui' | 'external_mutation';

const BUILTIN_READONLY_TOOLS = new Set([
  'read_file',
  'list_files',
  'search_files',
  'grep',
  'read_image',
  'web_search',
  'web_fetch',
  'browser_open',
  'browser_read',
  'browser_snapshot',
  'browser_screenshot',
  'browser_list_tabs',
  'browser_console_network',
  'tool_search',
  'tool_describe',
  'read_skill',
  'read_tool_result',
  'memory_search',
  'schedule_list',
  'flow_list',
  'bot_list',
  'docs_inspect_pdf',
  'docs_read_sheet',
  'ask_user',
  'attach_file',
]);

const READONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  return dotIdx > 0 ? trimmed.slice(dotIdx + 1) : trimmed;
}

/**
 * Classifies a tool invocation's side-effect tier under a strict fail-closed policy.
 */
export function resolveToolEffectClass(
  tool: ToolDefinition | undefined,
  rawName: string,
  input?: Data,
  allTools?: readonly ToolDefinition[],
): ToolEffectClass {
  const name = normalizeToolName(rawName);

  // Unwrap deferred `tool_call({ name, arguments })` so read-only deferred tools
  // (such as `read_tool_result` or read-only MCP tools) are classified accurately.
  if (name === 'tool_call') {
    const innerName =
      typeof input?.name === 'string' ? input.name.trim() : typeof input?.tool === 'string' ? input.tool.trim() : '';
    if (!innerName || normalizeToolName(innerName) === 'tool_call') {
      return 'external_mutation';
    }
    const innerArgs =
      input?.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Data)
        : input?.args && typeof input.args === 'object' && !Array.isArray(input.args)
          ? (input.args as Data)
          : undefined;
    const innerDef = allTools?.find(
      (t) => t.name === innerName || normalizeToolName(t.name) === normalizeToolName(innerName),
    );
    return resolveToolEffectClass(innerDef, innerName, innerArgs);
  }

  if (name === 'http_request') {
    const rawMethod = typeof input?.method === 'string' ? input.method.trim().toUpperCase() : 'GET';
    return READONLY_HTTP_METHODS.has(rawMethod || 'GET') ? 'readonly' : 'external_mutation';
  }

  if (name === 'browser_evaluate') {
    return 'ephemeral_ui';
  }

  if (BUILTIN_READONLY_TOOLS.has(name)) {
    return 'readonly';
  }

  if (rawName.startsWith('mcp_') || tool?.annotations) {
    return isReadOnlySafeMcpTool(rawName, tool?.annotations) ? 'readonly' : 'external_mutation';
  }

  return 'external_mutation';
}
