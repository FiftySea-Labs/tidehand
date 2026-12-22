import type { Data, ToolDefinition } from '../../shared/host';
import { isReadOnlySafeMcpTool } from '../policy/tool-risk';
import { unwrapDeferredToolCall } from '../tools/redaction';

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
  'browser_export_pdf',
  'browser_list_tabs',
  'browser_console_network',
  'tool_search',
  'tool_describe',
  'read_skill',
  'read_skill_file',
  'search_skill_registry',
  'read_tool_result',
  'memory_search',
  'memory_list',
  'session_history_search',
  'session_history_read',
  'schedule_list',
  'schedule_get',
  'flow_list',
  'list_flows',
  'get_flow',
  'list_flow_runs',
  'get_flow_run',
  'bot_list',
  'list_bots',
  'get_bot',
  'get_bot_task',
  'list_waits',
  'watcher_list',
  'webhook_list',
  'app_capabilities',
  'channel_list_targets',
  'vault_list',
  'code_outline',
  'code_references',
  'ssh_list_hosts',
  'android_list_devices',
  'android_device_state',
  'docs_inspect_pdf',
  'docs_read_sheet',
  'docs_read_docx',
  'docs_read_pptx',
  'docs_read_epub',
  'terminal_read',
  'html_preview',
  'proactive_recent_activity',
  'ask_user',
  'capture_screen',
  'request_user_location',
  'open_settings_link',
  'render_html_preview',
  'offer_mobile_actions',
  // `attach_file` only stages run-scoped attachment metadata (discarded if the turn fails)
  // and produces no external persistent side effects.
  'attach_file',
]);

// Built-in tools that may declare `readOnlyHint: true` for UX/approval ergonomics
// yet persist durable store state and must remain fail-closed (`external_mutation`).
const BUILTIN_NON_READONLY_OVERRIDES = new Set(['proactive_stay_silent']);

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
  resolveFlowStepToolName?: (stepId: string) => string | undefined,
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

  // Unwrap deferred `tool_call({ name, arguments })` and `invoke_flow_tool({ stepId, toolName, arguments })`
  // so read-only wrapped tools are classified accurately while self-wrapping or malformed payloads fail closed.
  if (name === 'tool_call' || name === 'invoke_flow_tool') {
    const unwrapped = unwrapDeferredToolCall(
      name,
      input ?? {},
      resolveFlowStepToolName ? { resolveFlowStepToolName } : undefined,
    );
    const innerName = unwrapped.effectiveName;
    if (
      !unwrapped.isWrapper ||
      unwrapped.malformedArguments ||
      innerName === name ||
      normalizeBuiltinToolName(innerName) === name
    ) {
      return 'external_mutation';
    }
    const innerDef = allTools?.find((t) => t.name === innerName);
    return resolveToolEffectClass(innerDef, innerName, unwrapped.effectiveInput, undefined, readOnlySafeMcpTools);
  }

  if (name === 'http_request') {
    const rawMethod = typeof input?.method === 'string' ? input.method.trim().toUpperCase() : 'GET';
    return READONLY_HTTP_METHODS.has(rawMethod || 'GET') ? 'readonly' : 'external_mutation';
  }

  if (name === 'browser_evaluate') {
    return 'ephemeral_ui';
  }

  if (BUILTIN_NON_READONLY_OVERRIDES.has(name)) {
    return 'external_mutation';
  }

  if (BUILTIN_READONLY_TOOLS.has(name)) {
    return 'readonly';
  }

  // Trust explicit read-only annotations on host-registered built-in tools (never MCP,
  // dynamic `cua_*` computer-use daemon tools, or external `__`-namespaced tools) so newly
  // added read-only built-ins never drift out of sync while external tools remain fail-closed.
  if (
    !trimmed.includes('__') &&
    !trimmed.toLowerCase().startsWith('cua_') &&
    tool?.annotations?.readOnlyHint === true &&
    tool.annotations.destructiveHint !== true
  ) {
    return 'readonly';
  }

  return 'external_mutation';
}
