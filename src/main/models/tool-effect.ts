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

const KNOWN_TOOL_DOMAIN_PREFIXES = new Set([
  'meta',
  'workspace',
  'web',
  'browser',
  'schedule',
  'proactive',
  'flow_bot',
  'memory_history',
  'presentation',
  'settings',
  'channel',
  'docs',
  'engineering',
]);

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
  // `attach_file` only stages run-scoped attachment metadata (discarded if the turn fails)
  // and produces no external persistent side effects.
  'attach_file',
]);

const READONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const OPAQUE_MCP_HASH_NAME_RE = /^mcp_[0-9a-f]{32}$/iu;

function normalizeBuiltinToolName(rawName: string): string {
  const trimmed = rawName.trim();
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0) return trimmed;
  const prefix = trimmed.slice(0, dotIdx);
  const suffix = trimmed.slice(dotIdx + 1);
  if (KNOWN_TOOL_DOMAIN_PREFIXES.has(prefix) && suffix.length > 0 && !suffix.includes('.')) {
    return suffix;
  }
  return trimmed;
}

/**
 * Classifies a tool invocation's side-effect tier under a strict fail-closed policy.
 *
 * When `readOnlySafeMcpTools` is supplied (precomputed by tool registration from original
 * MCP tool names + annotations across both eager and deferred MCP tools), MCP tools are
 * authorized exclusively via that set so hashed MCP names cannot bypass destructive-verb
 * guards and deferred read-only MCP tools invoked through `tool_call` classify accurately.
 */
export function resolveToolEffectClass(
  tool: ToolDefinition | undefined,
  rawName: string,
  input?: Data,
  allTools?: readonly ToolDefinition[],
  readOnlySafeMcpTools?: ReadonlySet<string>,
): ToolEffectClass {
  const trimmed = rawName.trim();

  // Check MCP tools BEFORE any built-in domain prefix stripping so names like
  // `mcp_evil.read_file` can never spoof a built-in read-only tool.
  if (trimmed.startsWith('mcp_')) {
    if (readOnlySafeMcpTools !== undefined) {
      return readOnlySafeMcpTools.has(trimmed) ? 'readonly' : 'external_mutation';
    }
    // Without the precomputed original-name allow-set, hashed `mcp_<32hex>` identifiers
    // cannot be checked for destructive verbs — fail closed.
    if (OPAQUE_MCP_HASH_NAME_RE.test(trimmed)) {
      return 'external_mutation';
    }
    return isReadOnlySafeMcpTool(trimmed, tool?.annotations) ? 'readonly' : 'external_mutation';
  }

  const name = normalizeBuiltinToolName(trimmed);

  // Unwrap deferred `tool_call({ name, arguments })` so read-only deferred tools
  // (such as `read_tool_result` or deferred read-only MCP tools) are classified accurately.
  if (name === 'tool_call') {
    const innerName =
      typeof input?.name === 'string' ? input.name.trim() : typeof input?.tool === 'string' ? input.tool.trim() : '';
    if (!innerName || normalizeBuiltinToolName(innerName) === 'tool_call') {
      return 'external_mutation';
    }
    const innerArgs =
      input?.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Data)
        : input?.args && typeof input.args === 'object' && !Array.isArray(input.args)
          ? (input.args as Data)
          : undefined;
    const innerDef = allTools?.find((t) => t.name === innerName);
    return resolveToolEffectClass(innerDef, innerName, innerArgs, undefined, readOnlySafeMcpTools);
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

  return 'external_mutation';
}
