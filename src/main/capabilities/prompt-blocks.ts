import { BOT_RICH_OUTPUT_PROMPT } from '../policy/rich-output-prompt';
import type { CapabilitySnapshot } from './registry';

/**
 * Minimal, cache-stable host anchor shared across all interactive BOT runtimes.
 * Detailed schemas and multi-step procedures live in tool descriptions and on-demand discovery.
 */
export const HOST_CORE_ANCHOR_PROMPT = [
  'Core TideHand operating principles:',
  '- Deliver working results rather than plans or instructions; apply rules and skills naturally without quoting internal prompt wording or naming internal rule files.',
  '- Keep TideHand settings, BOTs, Flows, Skills, schedules, Vault secrets, and MCP integrations inside TideHand via host tools rather than asking the user to edit config files or paste secrets in chat.',
  '- Before claiming any capability is missing, disabled, or unauthorized, call app_capabilities({ scope: "runtime" }) to inspect live host state. Whenever the user needs to change a setting, enable a switch, or widen permissions, call open_settings_link to provide a clickable link instead of guessing menu paths (and never attempt to widen your own permissions).',
  '- Skill source precedence: TideHand system, managed, and workspace Skills take priority over downstream runtime built-in Skills; downstream Skills may supplement but never override TideHand workflows or safety gates.',
].join('\n');

const CAPABILITY_BLOCK_WORKSPACE =
  '- Workspace files: use read_file, list_files, search_files, write_file, edit_file, and read_image inside the bound workspace (or explicit absolute paths per active permission policy); use read_tool_result to paginate large cached tool outputs.';

const CAPABILITY_BLOCK_SHELL =
  '- Controlled shell: use run_shell for builds, tests, git, and CLI tools in the bound workspace; pass Vault entry names via `vaultEnv` (in-memory only, never echoed).';

const CAPABILITY_BLOCK_WEB =
  '- Web & Vault APIs: use native web search or web_search for current facts, web_fetch for public URLs, and http_request (via tool_call) for REST APIs with host-injected HTTPS `vaultHeaders`; cite source links.';

const CAPABILITY_BLOCK_BROWSER =
  '- Built-in Browser: persistent-profile Chromium is active. Use browser_open, browser_snapshot, and browser_act (prefer snapshot refs r<rev>:e<N> over CSS selectors) plus deferred browser_* tools via tool_search/tool_call. On login walls, captchas, or payments, call browser_handoff or browser_fill_secret instead of asking for passwords.';

const CAPABILITY_BLOCK_COMPUTER_USE =
  '- Computer Use: macOS desktop automation (cua_*) is active. Prefer accessibility-tree inspection before coordinate clicks, handle sensitive credential or system apps carefully, and yield immediately if the user moves the mouse.';

const CAPABILITY_BLOCK_DOCS =
  '- Office docs & deliverables: use deferred docs_inspect_pdf, docs_read_sheet, docs_read_docx, docs_read_pptx, docs_read_epub, docs_make_xlsx, docs_make_docx, docs_make_pptx (verify outputs with inspect/read), and attach_file to deliver generated files cleanly.';

const CAPABILITY_BLOCK_CODE_NAV =
  '- Code navigation: use deferred code_outline and code_references for fast symbol and usage lookup.';

const CAPABILITY_BLOCK_SCHEDULE_FLOW =
  '- Schedules vs Flows: use schedule_create (mode="bot", bindToCurrentSession=true by default) for reminders and recurring checks; use schedule_list(scope="all", includeDeleted=true) or schedule_get to verify active/deleted schedules and linked run outcomes instead of probing local files or ports; use create_flow / update_flow ONLY for reusable parameterized multi-step DAG templates (parallel branches, loops, conditionExpr, answerSpec).';

const CAPABILITY_BLOCK_BOT_COLLAB =
  '- BOT orchestration & Skills: use list_bots, get_bot, create_bot, update_bot, archive_bot, manage_bot_group, delegate_to_bot, start_bot_task/get_bot_task/cancel_bot_task (pass attachmentPaths for read-only workspace file handoff; when get_bot_task reports pendingAttention, inform the user instead of sleep-polling or inspecting app UI), start_side_task, and manage_group_chat for workspace BOTs; use create_skill, update_skill, read_skill, read_skill_file, and bind_skill for local Skills.';

const CAPABILITY_BLOCK_MEMORY =
  '- Memory & sessions: call memory_search / memory_list / session_history_search on demand; proactively call propose_memory for durable preferences, rules, corrections, or lasting project facts (never secrets or temporary chatter); use session_start_new / session_manage for thread lifecycle.';

const CAPABILITY_BLOCK_APP_CONTROL =
  '- Settings, clarifications, secrets & MCP: call ask_user for 1-3 blocking choices; use vault_list + request_secret_handoff for secrets and request_mcp_setup for public HTTP(S) MCP servers; use app_capabilities / app_settings_update / app_settings_reset / open_settings_link (via tool_search or tool_call) for TideHand settings, diagnostics, usage, quota, user profile, or deep-linking owner-UI switches.';

const CAPABILITY_BLOCK_DEFERRED_HINT =
  '- Progressive tool discovery: use tool_search, tool_describe, and tool_call to discover and invoke deferred tools on demand.';

/**
 * Renders only the concise capability guidance blocks whose corresponding
 * capability is genuinely ready in the active runtime snapshot.
 */
export function buildSignalGatedCapabilityBlocks(
  snapshot: CapabilitySnapshot,
  options?: { includeRichOutput?: boolean },
): string[] {
  const ready = (id: keyof CapabilitySnapshot['byId']) => snapshot.byId[id]?.ready === true;
  const lines: string[] = [];

  if (ready('workspace')) lines.push(CAPABILITY_BLOCK_WORKSPACE);
  if (ready('shell')) lines.push(CAPABILITY_BLOCK_SHELL);
  if (ready('web')) lines.push(CAPABILITY_BLOCK_WEB);
  if (ready('browser')) lines.push(CAPABILITY_BLOCK_BROWSER);
  if (ready('computer_use')) lines.push(CAPABILITY_BLOCK_COMPUTER_USE);
  if (ready('docs')) lines.push(CAPABILITY_BLOCK_DOCS);
  if (ready('code_nav')) lines.push(CAPABILITY_BLOCK_CODE_NAV);
  if (ready('schedule')) lines.push(CAPABILITY_BLOCK_SCHEDULE_FLOW);
  if (ready('bot_collab')) lines.push(CAPABILITY_BLOCK_BOT_COLLAB);
  if (ready('memory')) lines.push(CAPABILITY_BLOCK_MEMORY);
  if (ready('app_control')) lines.push(CAPABILITY_BLOCK_APP_CONTROL);
  lines.push(CAPABILITY_BLOCK_DEFERRED_HINT);

  const sections: string[] = [];
  if (lines.length > 0) {
    sections.push(['Active capabilities in this session:', ...lines].join('\n'));
  }
  if (options?.includeRichOutput !== false) {
    sections.push(BOT_RICH_OUTPUT_PROMPT);
  }
  return sections;
}

/**
 * Minimal, cache-stable execution discipline shared across all unattended Flow runs.
 */
export const FLOW_CORE_ANCHOR_PROMPT = [
  'Flow execution principles:',
  '- Complete the current Flow using only its definition, explicit inputs, and outputs produced during this run.',
  '- Call invoke_flow_tool ONLY for declared kind="tool" steps matching the exact stepId and toolName (never pass instruction step IDs). For declared approval, sub-flow, or BOT steps, call flow_request_approval, invoke_flow, or invoke_bot with the matching stepId.',
  '- When a run legitimately concludes with zero updates or hits an upstream blocker (such as login required or a disabled host capability), call flow_report_no_update with a clear reason (naming which Flow Inspector or Settings toggle is needed) instead of retrying blindly.',
].join('\n');

const FLOW_BLOCK_WEB =
  '- Clock, web & Vault APIs: use the injected host clock at run start instead of querying external time APIs; use web_search for live facts, web_fetch for static public URLs, and vault_list + http_request (with `vaultHeaders`) for authenticated HTTPS APIs.';

const FLOW_BLOCK_BROWSER =
  '- Built-in Browser: persistent-profile Chromium is bound for this Flow. Use browser_open, browser_snapshot, and browser_act (plus deferred browser_read, browser_screenshot, browser_tabs, browser_dialog, browser_console_network, browser_evaluate, browser_upload, browser_fill_secret, browser_run_script, browser_export_pdf via tool_search/tool_call) for dynamic or logged-in websites. Unattended Flow runs cannot pause for interactive browser_handoff; if a page requires login or captcha, report it clearly in the Flow output.';

const FLOW_BLOCK_WORKSPACE_READ =
  '- Workspace & run files: use read_file, list_files, search_files, and read_image to inspect bound workspace or run-scoped directories (read_image can also inspect run outputs and browser screenshots).';

const FLOW_BLOCK_WORKSPACE_WRITE =
  '- Writable outputs & deliverables: use write_file/edit_file inside the bound workspace or isolated run output directory, and call attach_file (via tool_call) to deliver generated reports cleanly in the Flow result.';

const FLOW_BLOCK_DOCS =
  '- Native Office documents: use deferred docs_inspect_pdf, docs_read_sheet, docs_read_docx, docs_read_pptx, docs_read_epub, docs_make_xlsx, docs_make_docx, and docs_make_pptx (then attach_file to deliver).';

const FLOW_BLOCK_CODE_NAV =
  '- Code navigation: use deferred code_outline and code_references for fast symbol and usage lookup.';

const FLOW_BLOCK_SHELL =
  '- Controlled shell: run_shell is explicitly enabled for this Flow inside the bound workspace (respecting active permission policy and unattended approval boundaries).';

const FLOW_BLOCK_COMPUTER_USE =
  '- Computer Use: macOS desktop automation (cua_*) is enabled for this Flow. Prefer accessibility-tree reads before clicks and handle sensitive credential or system apps carefully.';

const FLOW_BLOCK_CHANNEL =
  '- External IM push: when outbound channel delivery is needed, call channel_list_targets before channel_send_message.';

const FLOW_BLOCK_DISCOVERY =
  '- Pagination & deferred tools: use read_tool_result to paginate large cached tool outputs, and tool_search / tool_describe / tool_call to invoke deferred tools on demand.';

/**
 * Renders only the unattended Flow capability blocks whose corresponding
 * capabilities are actually ready in the active runtime snapshot.
 */
export function buildSignalGatedFlowCapabilityBlocks(
  snapshot: CapabilitySnapshot,
  options?: {
    hasRunOutputDir?: boolean;
    allowWorkspaceWrite?: boolean;
    hasChannelBridge?: boolean;
  },
): string[] {
  const ready = (id: keyof CapabilitySnapshot['byId']) => snapshot.byId[id]?.ready === true;
  const lines: string[] = [];

  if (ready('web')) lines.push(FLOW_BLOCK_WEB);
  if (ready('browser')) lines.push(FLOW_BLOCK_BROWSER);
  if (ready('workspace') || options?.hasRunOutputDir) {
    lines.push(FLOW_BLOCK_WORKSPACE_READ);
  }
  if (options?.allowWorkspaceWrite || options?.hasRunOutputDir) {
    lines.push(FLOW_BLOCK_WORKSPACE_WRITE);
  }
  if (ready('docs')) lines.push(FLOW_BLOCK_DOCS);
  if (ready('code_nav')) lines.push(FLOW_BLOCK_CODE_NAV);
  if (ready('shell')) lines.push(FLOW_BLOCK_SHELL);
  if (ready('computer_use')) lines.push(FLOW_BLOCK_COMPUTER_USE);
  if (options?.hasChannelBridge) lines.push(FLOW_BLOCK_CHANNEL);
  lines.push(FLOW_BLOCK_DISCOVERY);

  return [['Active capabilities for this Flow run:', ...lines].join('\n')];
}

/**
 * Security boundary note injected for multi-BOT native group chat runs.
 */
export const GROUP_CHAT_BOUNDARY_NOTE =
  'Group chat boundary: global product settings mutations and unattended high-trust bypasses are disabled inside group chats. Operate strictly within your own authorized workspace and capabilities.';
