import { BOT_RICH_OUTPUT_PROMPT } from '../domains/rich-output-prompt';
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
  '- Computer Use: macOS desktop automation (cua_*) is active. Prefer accessibility-tree inspection before coordinate clicks, respect sensitive-app gates (Keychain/password managers/System Settings), and yield immediately if the user moves the mouse.';

const CAPABILITY_BLOCK_DOCS =
  '- Office docs & deliverables: use deferred docs_inspect_pdf, docs_read_sheet, docs_make_xlsx, docs_make_docx, docs_make_pptx (verify outputs with inspect/read), and attach_file to deliver generated files cleanly.';

const CAPABILITY_BLOCK_CODE_NAV =
  '- Code navigation: use deferred code_outline and code_references for fast symbol and usage lookup.';

const CAPABILITY_BLOCK_SCHEDULE_FLOW =
  '- Schedules vs Flows: use schedule_create (mode="bot", bindToCurrentSession=true by default) for reminders and recurring checks; use create_flow / update_flow ONLY for reusable parameterized multi-step DAG templates (parallel branches, loops, conditionExpr, answerSpec).';

const CAPABILITY_BLOCK_BOT_COLLAB =
  '- BOT orchestration & Skills: use list_bots, get_bot, create_bot, update_bot, archive_bot, manage_bot_group, delegate_to_bot, start_bot_task/get_bot_task/cancel_bot_task, start_side_task, and manage_group_chat for workspace BOTs; use create_skill, update_skill, read_skill, read_skill_file, and bind_skill for local Skills.';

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
