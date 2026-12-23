import type { Data, ToolAnnotations } from '../../../shared/host';
import type { SubagentRuntimePolicy, SubagentToolProfile } from '../../../shared/subagents';
import { isReadOnlySafeMcpTool } from '../../policy/tool-risk';
import { DISCOVERY_TOOL_NAMES, type BuiltinToolSpec } from '../tool-registry';
import { isReadOnlyToolProfile, mountsWorkspaceForProfile } from './presets';

/**
 * Hard security denylist: these tools are NEVER grantable to any ephemeral
 * subagent regardless of parent permission policy, profile, or allowedTools.
 */
export const SUBAGENT_HARD_DENYLIST: ReadonlySet<string> = new Set([
  // Entity, group, and Flow lifecycle mutations
  'create_bot',
  'update_bot',
  'archive_bot',
  'manage_bot_group',
  'manage_group_chat',
  'group_handoff',
  'create_flow',
  'update_flow',
  'delete_flow',
  // App & host settings, secrets, and host-level control
  'open_settings_link',
  'app_capabilities',
  'app_settings_update',
  'app_settings_reset',
  'request_mcp_setup',
  'request_secret_handoff',
  'vault_list',
  'browser_fill_secret',
  'capture_screen',
  'ssh_manage_host',
  // Persistent memory, sessions, skills, schedules, watchers, webhooks, and proactive engines
  'propose_memory',
  'forget_memory',
  'session_start_new',
  'session_manage',
  'schedule_create',
  'schedule_update',
  'schedule_set_enabled',
  'schedule_delete',
  'schedule_run_now',
  'schedule_report_no_update',
  'schedule_report_failure',
  'schedule_set_open_item',
  'proactive_emit_feedback',
  'proactive_queue_briefing',
  'proactive_stay_silent',
  'proactive_checklist_manage',
  'await_event',
  'close_wait',
  'watcher_create',
  'watcher_set_enabled',
  'webhook_create',
  'webhook_set_enabled',
  'propose_skill_learning',
  'create_skill',
  'update_skill',
  'install_skill',
  'bind_skill',
  // Direct user interaction preemption & rich presentation takeover
  'ask_user',
  'withdraw_ask_user',
  'offer_mobile_actions',
  'render_interactive_card',
  'render_html_preview',
  'html_preview',
  'request_user_location',
  'browser_handoff',
  'channel_send_message',
  'channel_send_file',
  // Nested subagents, side tasks, and cross-object delegations (MAX_SUBAGENT_DEPTH = 1)
  'run_subagent',
  'start_side_task',
  'message_side_task',
  'start_bot_task',
  'get_bot_task',
  'cancel_bot_task',
  'delegate_to_bot',
  'invoke_bot',
  'invoke_flow',
  'invoke_flow_tool',
  'flow_request_approval',
  'flow_report_no_update',
]);

export const WEB_ONLY_ALLOWED_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_fetch', 'read_tool_result']);

export const WORKSPACE_READ_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'list_files',
  'search_files',
  'read_file',
  'read_image',
  'code_outline',
  'code_references',
  'docs_inspect_pdf',
  'docs_read_sheet',
  'docs_read_docx',
  'docs_read_pptx',
  'docs_read_epub',
  'read_tool_result',
  'attach_file',
  'read_skill',
  'read_skill_file',
  'session_history_search',
  'session_history_read',
  'project_memory_read',
  'project_memory_propose',
  'project_search',
  'list_bots',
  'get_bot',
  'list_flows',
  'get_flow',
]);

export const RESEARCH_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...WORKSPACE_READ_ALLOWED_TOOLS,
  ...WEB_ONLY_ALLOWED_TOOLS,
]);

export const WORKSPACE_WRITE_EXTRA_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'docs_make_xlsx',
  'docs_make_docx',
  'docs_make_pptx',
  'docs_render_pdf',
  'run_shell',
  'terminal_start',
  'terminal_read',
  'terminal_write',
  'terminal_stop',
  'http_request',
  'generate_image',
]);

export const WORKSPACE_WRITE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...RESEARCH_ALLOWED_TOOLS,
  ...WORKSPACE_WRITE_EXTRA_TOOLS,
]);

export function buildSubagentRuntimePolicy(params: {
  toolProfile: SubagentToolProfile;
  parentReadOnly?: boolean;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
}): SubagentRuntimePolicy {
  const effectiveProfile: SubagentToolProfile =
    params.parentReadOnly && !isReadOnlyToolProfile(params.toolProfile) ? 'workspace_read' : params.toolProfile;
  const readOnlyOnly = params.parentReadOnly === true || isReadOnlyToolProfile(effectiveProfile);
  const mountWorkspace = mountsWorkspaceForProfile(effectiveProfile);
  const allowedTools = params.allowedTools?.length ? [...new Set(params.allowedTools)] : undefined;
  const disallowedTools = params.disallowedTools?.length ? [...new Set(params.disallowedTools)] : undefined;
  // `workspace_write` and `inherit` without custom allow/deny lists may use `native_confined_workspace`;
  // read-only / unmounted profiles or explicit caller allow/deny filters force `host_controlled_strict`.
  const hasCustomToolFilter = Boolean(
    (allowedTools && allowedTools.length > 0) ||
      (disallowedTools && disallowedTools.length > 0) ||
      (effectiveProfile !== 'workspace_write' && effectiveProfile !== 'inherit'),
  );
  return {
    toolProfile: effectiveProfile,
    readOnlyOnly,
    mountWorkspace,
    ...(allowedTools ? { allowedTools } : {}),
    ...(disallowedTools ? { disallowedTools } : {}),
    hasCustomToolFilter,
  };
}

export function readSubagentRuntimePolicy(origin: Data | undefined): SubagentRuntimePolicy | undefined {
  if (!origin || origin.ephemeralSubagent !== true) return undefined;
  const raw = origin.subagentPolicy;
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const toolProfile = typeof rec.toolProfile === 'string' ? (rec.toolProfile as SubagentToolProfile) : 'research';
  const readOnlyOnly = rec.readOnlyOnly === true || origin.readOnlyOnly === true;
  const mountWorkspace = rec.mountWorkspace !== false && mountsWorkspaceForProfile(toolProfile);
  const allowedTools = Array.isArray(rec.allowedTools)
    ? rec.allowedTools.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  const disallowedTools = Array.isArray(rec.disallowedTools)
    ? rec.disallowedTools.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    toolProfile,
    readOnlyOnly,
    mountWorkspace,
    ...(allowedTools?.length ? { allowedTools } : {}),
    ...(disallowedTools?.length ? { disallowedTools } : {}),
    hasCustomToolFilter: rec.hasCustomToolFilter === true,
  };
}

/**
 * Authoritative monotonic tool gate shared identically by `register-tools.ts`
 * (declaration filtering) and `tools.ts` (runtime execution enforcement).
 */
export function isSubagentToolAllowed(params: {
  policy: SubagentRuntimePolicy;
  toolName: string;
  spec?: Pick<BuiltinToolSpec, 'name' | 'domain' | 'annotations'>;
  mcpTool?: { name: string; annotations?: ToolAnnotations };
}): boolean {
  const { policy, toolName, spec, mcpTool } = params;
  if (!toolName) return false;
  if (DISCOVERY_TOOL_NAMES.has(toolName)) return true;

  // 1. Hard denylist and explicit caller denylist always win.
  if (SUBAGENT_HARD_DENYLIST.has(toolName)) return false;
  if (policy.disallowedTools?.includes(toolName)) return false;

  // 2. Explicit allowlist intersects (never widens) the profile ceiling.
  if (policy.allowedTools?.length && !policy.allowedTools.includes(toolName)) {
    return false;
  }

  // 3. Profile ceiling check.
  if (policy.toolProfile === 'none') {
    return false;
  }

  const isMcp = toolName.startsWith('mcp_') || spec?.domain === 'mcp';
  if (isMcp) {
    if (policy.toolProfile === 'web_only') return false;
    if (policy.readOnlyOnly) {
      return Boolean(mcpTool && isReadOnlySafeMcpTool(mcpTool.name, mcpTool.annotations));
    }
    return true;
  }

  if (policy.toolProfile === 'web_only') {
    return WEB_ONLY_ALLOWED_TOOLS.has(toolName);
  }
  if (policy.toolProfile === 'workspace_read') {
    return WORKSPACE_READ_ALLOWED_TOOLS.has(toolName);
  }
  if (policy.toolProfile === 'research') {
    return RESEARCH_ALLOWED_TOOLS.has(toolName);
  }
  if (policy.toolProfile === 'workspace_write') {
    if (policy.readOnlyOnly) {
      return RESEARCH_ALLOWED_TOOLS.has(toolName);
    }
    return WORKSPACE_WRITE_ALLOWED_TOOLS.has(toolName);
  }

  // `inherit` profile: respect readOnlyOnly if clamped, otherwise allow parent-eligible tools outside denylist.
  if (policy.readOnlyOnly) {
    return spec?.annotations.readOnlyHint === true || RESEARCH_ALLOWED_TOOLS.has(toolName);
  }
  return true;
}
