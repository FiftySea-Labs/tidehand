import { summarizeShellCommandIntent } from '@tidehand/i18n';
import type { Data } from '../../shared/host';
import type { ToolStepLabelFormatter } from './types';

const TOOL_SEARCH_NAME = 'tool_search';
const TOOL_DESCRIBE_NAME = 'tool_describe';
const TOOL_CALL_NAME = 'tool_call';

function basenameFromPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.split(/[\\/]/).filter(Boolean).pop() || raw;
}

function hostFromUrl(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  try {
    return new URL(trimmed).hostname;
  } catch {
    return '';
  }
}

const STEP_LABEL_REGISTRY = new Map<string, ToolStepLabelFormatter>([
  [TOOL_SEARCH_NAME, () => 'Search built-in tools'],
  [TOOL_DESCRIBE_NAME, () => 'Inspect tool schema'],
  [
    'read_file',
    (input) => {
      const file = basenameFromPath(input.path);
      return file ? `Read ${file}` : 'Read file';
    },
  ],
  ['list_files', () => 'List workspace files'],
  ['search_files', () => 'Search workspace files'],
  [
    'write_file',
    (input) => {
      const file = basenameFromPath(input.path);
      return file ? `Write ${file}` : 'Write file';
    },
  ],
  [
    'edit_file',
    (input) => {
      const file = basenameFromPath(input.path);
      return file ? `Edit ${file}` : 'Edit file';
    },
  ],
  [
    'web_search',
    (input) => {
      const query = typeof input.query === 'string' ? input.query.trim().slice(0, 60) : '';
      return query ? `Search web: ${query}` : 'Search web';
    },
  ],
  [
    'web_fetch',
    (input) => {
      const host = hostFromUrl(input.url);
      return host ? `Read ${host}` : 'Read webpage';
    },
  ],
  [
    'http_request',
    (input) => {
      const method = typeof input.method === 'string' ? input.method.toUpperCase() : 'GET';
      const host = hostFromUrl(input.url);
      return host ? `${method} ${host}` : `HTTP ${method}`;
    },
  ],
  [
    'browser_open',
    (input) => {
      const host = hostFromUrl(input.url);
      return host ? `Open ${host} in browser` : 'Open page in browser';
    },
  ],
  [
    'browser_navigate',
    (input) => {
      const host = hostFromUrl(input.url);
      return host ? `Open ${host} in browser` : 'Open page in browser';
    },
  ],
  ['browser_snapshot', () => 'Inspect browser page'],
  [
    'browser_act',
    (input) => {
      const action = typeof input.action === 'string' ? input.action : 'act';
      return `Browser ${action}`;
    },
  ],
  ['browser_read', () => 'Read browser page text'],
  ['browser_screenshot', () => 'Capture browser screenshot'],
  ['browser_tabs', () => 'Manage browser tabs'],
  ['browser_dialog', () => 'Handle browser dialog'],
  ['browser_console_network', () => 'Inspect browser diagnostics'],
  ['browser_evaluate', () => 'Evaluate browser script'],
  ['browser_handoff', () => 'Hand off browser to user'],
  ['browser_upload', () => 'Upload file in browser'],
  ['browser_fill_secret', () => 'Fill Vault secret in browser'],
  ['browser_run_script', () => 'Run browser automation script'],
  ['browser_export_pdf', () => 'Export browser page to PDF'],
  ['browser_click', () => 'Click in browser'],
  ['browser_type', () => 'Type in browser'],
  [
    'attach_file',
    (input) => {
      const raw =
        typeof input.name === 'string' && input.name.trim() ? input.name.trim() : basenameFromPath(input.path);
      return raw ? `Attach ${raw}` : 'Attach file';
    },
  ],
  ['read_tool_result', () => 'Read cached tool output'],
  ['memory_search', () => 'Search BOT memories'],
  ['memory_list', () => 'List BOT memories'],
  ['propose_memory', () => 'Propose BOT memory'],
  ['forget_memory', () => 'Forget BOT memory'],
  ['session_history_search', () => 'Search past conversations'],
  ['session_history_read', () => 'Read past conversation'],
  [
    'render_html_preview',
    (input) => {
      const title = typeof input.title === 'string' ? input.title.trim().slice(0, 60) : '';
      return title ? `Preview ${title}` : 'Render HTML preview';
    },
  ],
  [
    'render_interactive_card',
    (input) => {
      const title = typeof input.title === 'string' ? input.title.trim().slice(0, 60) : '';
      return title ? `Card: ${title}` : 'Render interactive card';
    },
  ],
  ['create_flow', () => 'Create Flow'],
  ['update_flow', () => 'Update Flow'],
  ['delete_flow', () => 'Delete Flow'],
  ['list_flow_runs', () => 'List Flow runs'],
  ['get_flow_run', () => 'Inspect Flow run'],
  ['invoke_flow', () => 'Run Flow'],
  ['invoke_bot', () => 'Call BOT'],
  ['delegate_to_bot', () => 'Delegate to BOT'],
  ['start_side_task', () => 'Start side task'],
  ['message_side_task', () => 'Follow up on side task'],
  [
    'run_subagent',
    (input) => {
      if (Array.isArray(input.tasks) && input.tasks.length > 0) {
        const roles = input.tasks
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
        return roles.length > 0 ? `Run subagents (${roles.join(', ')})` : `Run ${input.tasks.length} subagents`;
      }
      const role = typeof input.role === 'string' && input.role.trim() ? input.role.trim() : '';
      const preset = typeof input.preset === 'string' && input.preset.trim() ? input.preset.trim() : '';
      return role || preset ? `Run subagent · ${role || preset}` : 'Run subagent';
    },
  ],
  ['list_flows', () => 'List Flows'],
  ['get_flow', () => 'Inspect Flow'],
  ['list_bots', () => 'List BOTs'],
  [
    'create_bot',
    (input) => {
      const label = typeof input.name === 'string' ? input.name.trim().slice(0, 50) : '';
      return label ? `Create BOT: ${label}` : 'Create BOT';
    },
  ],
  ['get_bot', () => 'Inspect BOT'],
  ['update_bot', () => 'Update BOT'],
  ['archive_bot', () => 'Archive BOT'],
  ['manage_bot_group', () => 'Manage BOT group'],
  [
    'search_skill_registry',
    (input) => {
      const q = typeof input.query === 'string' && input.query.trim() ? input.query.trim().slice(0, 40) : '';
      return q ? `Search skills: ${q}` : 'Search skill registry';
    },
  ],
  [
    'install_skill',
    (input) => {
      const label =
        typeof input.name === 'string' && input.name.trim()
          ? input.name.trim().slice(0, 50)
          : typeof input.source === 'string' && input.source.trim()
            ? input.source.trim().slice(0, 50)
            : '';
      return label ? `Install skill ${label}` : 'Install remote skill';
    },
  ],
  [
    'create_skill',
    (input) => {
      const label =
        typeof input.name === 'string' && input.name.trim()
          ? input.name.trim().slice(0, 50)
          : typeof input.slug === 'string'
            ? input.slug.trim().slice(0, 50)
            : '';
      return label ? `Create skill: ${label}` : 'Create skill';
    },
  ],
  ['update_skill', () => 'Update skill'],
  ['read_skill', () => 'Read skill'],
  ['read_skill_file', () => 'Read skill file'],
  ['bind_skill', (input) => (input.bound === false ? 'Unbind skill' : 'Bind skill')],
  [
    'schedule_create',
    (input) => {
      const label = typeof input.name === 'string' ? input.name.trim().slice(0, 50) : '';
      return label ? `Create schedule: ${label}` : 'Create schedule';
    },
  ],
  ['schedule_list', () => 'List schedules'],
  ['schedule_get', () => 'Inspect schedule'],
  ['schedule_update', () => 'Update schedule'],
  ['schedule_set_enabled', (input) => (input.enabled === false ? 'Pause schedule' : 'Resume schedule')],
  ['schedule_delete', () => 'Delete schedule'],
  ['schedule_run_now', () => 'Run schedule now'],
  ['schedule_set_open_item', () => 'Record open item'],
  ['schedule_report_no_update', () => 'Report no update'],
  ['schedule_report_failure', () => 'Report schedule failure'],
  ['flow_report_no_update', () => 'Report no update'],
  ['app_capabilities', () => 'Inspect TideHand capabilities & settings'],
  [
    'app_settings_update',
    (input) => {
      const section = typeof input.section === 'string' ? input.section.trim().slice(0, 40) : '';
      return section ? `Update setting: ${section}` : 'Update TideHand setting';
    },
  ],
  [
    'app_settings_reset',
    (input) => {
      const section = typeof input.section === 'string' ? input.section.trim().slice(0, 40) : '';
      return section ? `Reset setting: ${section}` : 'Reset TideHand setting';
    },
  ],
  ['open_settings_link', () => 'Link to Settings'],
  ['ask_user', () => 'Ask user for clarification'],
  ['withdraw_ask_user', () => 'Withdraw pending question'],
  ['capture_screen', () => 'Capture screen'],
  ['request_user_location', () => 'Request user location'],
  ['offer_mobile_actions', () => 'Offer mobile quick actions'],
  ['vault_list', () => 'List Vault credentials'],
  ['request_secret_handoff', () => 'Request Vault secret'],
  ['request_mcp_setup', () => 'Set up MCP server'],
  ['flow_request_approval', () => 'Flow approval checkpoint'],
  ['start_bot_task', () => 'Start background BOT task'],
  ['get_bot_task', () => 'Check background BOT task'],
  ['cancel_bot_task', () => 'Cancel background BOT task'],
  ['message_side_task', () => 'Follow up on side task'],
  ['terminal_start', () => 'Start background terminal'],
  ['terminal_read', () => 'Read terminal output'],
  ['terminal_write', () => 'Write to terminal'],
  ['terminal_stop', () => 'Stop background terminal'],
  ['generate_image', () => 'Generate image'],
  ['html_preview', () => 'Preview HTML artifact'],
  ['manage_group_chat', () => 'Manage group chat'],
  ['group_handoff', () => 'Hand off to group member'],
  ['channel_list_targets', () => 'List external IM targets'],
  ['channel_send_message', () => 'Send external IM message'],
  ['channel_send_file', () => 'Send external IM file'],
  ['proactive_emit_feedback', () => 'Share proactive update'],
  ['proactive_queue_briefing', () => 'Queue for next briefing'],
  ['proactive_stay_silent', () => 'Stay silent (no update)'],
  ['proactive_recent_activity', () => 'Inspect Initiative log'],
  ['proactive_checklist_manage', () => 'Update Initiative focus'],
  ['await_event', () => 'Register async event wait'],
  ['list_waits', () => 'List pending event waits'],
  ['close_wait', () => 'Close event wait'],
  ['watcher_list', () => 'List workspace watchers'],
  ['watcher_create', () => 'Create workspace watcher'],
  ['watcher_set_enabled', () => 'Toggle workspace watcher'],
  ['webhook_list', () => 'List inbound webhooks'],
  ['webhook_create', () => 'Create inbound webhook'],
  ['webhook_set_enabled', () => 'Toggle inbound webhook'],
  ['docs_inspect_pdf', () => 'Inspect PDF document'],
  ['project_memory_read', () => 'Read project shared memory'],
  ['project_memory_write', () => 'Update project shared memory'],
  ['project_memory_propose', () => 'Propose project memory update'],
  ['project_search', () => 'Search project files'],
  ['docs_read_sheet', () => 'Read spreadsheet'],
  ['docs_read_docx', () => 'Read Word document'],
  ['docs_read_pptx', () => 'Read PowerPoint deck'],
  ['docs_read_epub', () => 'Read EPUB ebook'],
  ['docs_make_xlsx', () => 'Create Excel spreadsheet'],
  ['docs_make_docx', () => 'Create Word document'],
  ['docs_make_pptx', () => 'Create PowerPoint deck'],
  ['docs_render_pdf', () => 'Render PDF document'],
  ['code_outline', () => 'Extract code outline'],
  ['code_references', () => 'Find code references'],
  [
    'run_shell',
    (input) => {
      const cmd = typeof input.command === 'string' ? input.command : '';
      return summarizeShellCommandIntent(cmd, 'en') ?? 'Run shell command';
    },
  ],
  ['ssh_list_hosts', () => 'List SSH hosts'],
  ['ssh_manage_host', () => 'Manage SSH host'],
  [
    'ssh_exec',
    (input) => {
      const cmd = typeof input.command === 'string' ? input.command : '';
      return summarizeShellCommandIntent(cmd, 'en') ?? 'Run SSH command';
    },
  ],
  ['android_list_devices', () => 'List Android devices'],
  ['android_device_state', () => 'Inspect Android screen'],
  ['android_act', () => 'Control Android device'],
]);

/**
 * Formats a concise human-readable label for a tool execution step, recursively
 * unwrapping deferred `tool_call` and `invoke_flow_tool` wrappers.
 */
export function formatToolStepLabel(name: string, input: Data, serverName?: string, toolLabel?: string): string {
  if (name === TOOL_CALL_NAME) {
    const inner = typeof input.name === 'string' ? input.name : '';
    const innerArgs =
      input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Data)
        : {};
    if (inner) return formatToolStepLabel(inner, innerArgs, serverName, toolLabel);
    return 'Run deferred tool';
  }
  if (name === 'invoke_flow_tool') {
    const inner = typeof input.toolName === 'string' ? input.toolName : '';
    const innerArgs =
      input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
        ? (input.arguments as Data)
        : {};
    if (inner) return formatToolStepLabel(inner, innerArgs, serverName, toolLabel);
    return 'Run step tool';
  }
  const formatter = STEP_LABEL_REGISTRY.get(name);
  if (formatter) return formatter(input);
  if (serverName && toolLabel) return `${serverName} · ${toolLabel}`;
  return toolLabel ?? name;
}
