import { BOT_RICH_OUTPUT_PROMPT } from './rich-output-prompt';
import { HOST_CORE_ANCHOR_PROMPT } from '../capabilities/prompt-blocks';

export { HOST_CORE_ANCHOR_PROMPT } from '../capabilities/prompt-blocks';

/**
 * Fallback baseline capability prompt used only when no runtime capability
 * snapshot is available (e.g., context token pre-estimation or group chats).
 * Interactive BOT runs assemble a signal-gated, three-layer system prompt via
 * `assembleBotSystemContext` in `src/main/capabilities/context-assembler.ts`.
 */
export const BOT_CAPABILITY_PROMPT = [HOST_CORE_ANCHOR_PROMPT, BOT_RICH_OUTPUT_PROMPT].join('\n');

/**
 * Concise capability and execution-boundary guidance injected into Flow system
 * prompts so Flows consistently use web search, built-in browser, workspace
 * tools, and progressive tool discovery without attempting interactive handoffs.
 */
export const FLOW_CAPABILITY_PROMPT = [
  'Capability boundaries:',
  '- Clock, web & Vault APIs: use the injected host clock at run start instead of querying external time APIs; use web_search for live facts, web_fetch for static public URLs, and vault_list + http_request (with `vaultHeaders`) for authenticated HTTPS APIs.',
  '- Built-in Browser: when bound to a browser profile, use browser_open, browser_snapshot, and browser_act (plus deferred browser_read, browser_screenshot, browser_tabs, browser_dialog, browser_console_network, browser_evaluate, browser_upload, browser_fill_secret, browser_run_script, browser_export_pdf via tool_search/tool_call) for dynamic or logged-in websites. Unattended Flow runs cannot pause for interactive browser_handoff; if a page requires login or captcha, report it clearly in the Flow output.',
  '- Workspace, deliverables, early exit & deferred tools: use read_file, list_files, search_files, and read_image to inspect bound workspace or run-scoped directories (read_image can also inspect run outputs and browser screenshots). When a writable workspace or isolated run output directory is provided, use write_file/edit_file or native Office generators (docs_make_xlsx, docs_make_docx, docs_make_pptx via tool_call) to produce reports and call attach_file (via tool_call) to deliver them cleanly in the Flow result. Only call invoke_flow_tool for declared kind="tool" steps matching the exact stepId and toolName (never pass instruction step IDs). When a run legitimately concludes with zero updates or an upstream blocker (such as login required) so downstream write steps must be skipped, call flow_report_no_update with a clear reason to settle cleanly instead of failing. For declared approval or sub-flow steps, call flow_request_approval or invoke_flow with the matching stepId. When external IM channels are configured with schedule push enabled, use channel_list_targets and channel_send_message. Use read_tool_result to paginate large cached tool outputs.',
].join('\n');
