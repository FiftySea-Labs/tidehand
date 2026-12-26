import { z } from 'zod';
import { defineBuiltinTool, type BuiltinToolSpec } from '../domains/tool-registry';

// ---------------------------------------------------------------------------
// Direct Built-in Browser Tool Specs (3 compact high-frequency tools <= 1.5 KB)
// ---------------------------------------------------------------------------

export const browserOpenSchema = z.strictObject({
  url: z.string().trim().min(1).max(4096),
  newTab: z.boolean().optional(),
  tabId: z.string().trim().min(1).max(120).optional(),
});

export const browserSnapshotSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  interactiveOnly: z.boolean().optional(),
  maxChars: z.number().int().min(1000).max(20_000).optional(),
});

export const browserActSchema = z.strictObject({
  action: z.enum(['click', 'type', 'fill', 'press', 'select', 'check', 'hover', 'scroll', 'wait']),
  tabId: z.string().trim().min(1).max(120).optional(),
  ref: z.string().trim().min(1).max(64).optional(),
  selector: z.string().trim().min(1).max(500).optional(),
  text: z.string().max(8000).optional(),
  key: z.string().trim().min(1).max(64).optional(),
  value: z.string().max(1000).optional(),
  checked: z.boolean().optional(),
  direction: z.enum(['down', 'up', 'top', 'bottom']).optional(),
  amount: z.number().int().min(50).max(5000).optional(),
  waitMs: z.number().int().min(100).max(10_000).optional(),
  waitForText: z.string().trim().min(1).max(200).optional(),
});

// ---------------------------------------------------------------------------
// Deferred Built-in Browser Tool Specs (7 on-demand tools via tool_search/call)
// ---------------------------------------------------------------------------

export const browserReadSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  offset: z.number().int().min(0).max(5_000_000).optional().describe('Character offset for pagination (default 0).'),
  maxChars: z.number().int().min(100).max(32_000).optional().describe('Max chars returned (100-32000, default 16000).'),
});

export const browserScreenshotSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  fullPage: z.boolean().optional().describe('Capture full scrollable page (default false).'),
  format: z
    .enum(['png', 'jpeg'])
    .optional()
    .describe('Optional image format (defaults to png, auto-compressing to jpeg when > 4.5 MiB).'),
  quality: z
    .number()
    .int()
    .min(40)
    .max(95)
    .optional()
    .describe('JPEG quality (40-95) when format is "jpeg" (default 82).'),
});

export const browserTabsSchema = z.strictObject({
  action: z
    .enum(['list', 'select', 'new', 'close', 'back', 'forward', 'reload'])
    .optional()
    .default('list')
    .describe('Tab management operation (default "list").'),
  tabId: z.string().trim().min(1).max(120).optional().describe('Target tab ID for select/close/navigation.'),
  tabIds: z
    .array(z.string().trim().min(1).max(120))
    .min(1)
    .max(40)
    .optional()
    .describe('Target tab IDs for batch action="close".'),
  url: z.string().trim().min(1).max(4096).optional().describe('Optional URL for action="new".'),
});

export const browserDialogSchema = z.strictObject({
  action: z
    .enum(['status', 'configure'])
    .optional()
    .describe('Inspect recent auto-dismissed dialogs or set next dialog policy.'),
  accept: z.boolean().optional().describe('Whether to accept the next browser dialog (default false).'),
  promptText: z.string().max(1000).optional().describe('Optional text for prompt() dialogs.'),
});

export const browserConsoleNetworkSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(['console', 'network', 'both']).optional().describe('Which diagnostics to inspect (default both).'),
  failedOnly: z.boolean().optional().describe('Only return error console entries and failed (>=400) network requests.'),
  limit: z.number().int().min(1).max(50).optional().describe('Max entries per category (default 25).'),
});

export const browserEvaluateSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  expression: z.string().trim().min(1).max(8000).describe('JavaScript expression to evaluate in the page context.'),
});

export const browserHandoffSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  reason: z.enum(['login', 'captcha', 'payment', 'other']).describe('Why human intervention is needed.'),
  note: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .describe('Clear short instruction telling the user what to complete in the browser window.'),
});

export const browserUploadSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  ref: z.string().trim().min(1).max(64).optional().describe('Revision-scoped ref for the file input element.'),
  selector: z.string().trim().min(1).max(500).optional().describe('Fallback CSS selector for the file input element.'),
  paths: z
    .array(z.string().trim().min(1).max(4096))
    .min(1)
    .max(10)
    .describe('Authorized workspace or folder file paths to upload.'),
});

export const browserFillSecretSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  ref: z.string().trim().min(1).max(64).optional().describe('Revision-scoped ref of the password/secret input field.'),
  selector: z.string().trim().min(1).max(500).optional().describe('Fallback CSS selector of the input field.'),
  vaultName: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .describe('Exact secret entry name stored in TideHand Vault (plaintext is never exposed to the model).'),
  submit: z.boolean().optional().describe('Press Enter after filling (default false).'),
});

export const browserRunScriptSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  script: z
    .string()
    .trim()
    .min(1)
    .max(12_000)
    .describe(
      'Async JS body using sandbox helpers: goto, snapshot, read, click, fill, press, scroll, wait, url, title, log. Return a JSON-serializable summary.',
    ),
  timeoutMs: z.number().int().min(1_000).max(20_000).optional().describe('Timeout in ms (default 15000, max 20000).'),
});

export const browserExportPdfSchema = z.strictObject({
  tabId: z.string().trim().min(1).max(120).optional(),
  fileName: z.string().trim().min(1).max(120).optional().describe('Optional PDF file name (e.g. report.pdf).'),
  format: z.enum(['A4', 'Letter', 'Legal']).optional().describe('Paper size format (default A4).'),
  landscape: z.boolean().optional().describe('Use landscape orientation (default false).'),
  printBackground: z.boolean().optional().describe('Include background graphics (default true).'),
});

// ---------------------------------------------------------------------------
// BuiltinToolSpec Exports
// ---------------------------------------------------------------------------

export const BROWSER_OPEN_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_open',
  domain: 'browser',
  description: 'Open URL in built-in browser.',
  guidance:
    'Use browser_open for JS-rendered SPAs, interactive sites, or pages requiring login state saved in this profile. Use web_fetch for simple static public pages.',
  searchAlias: 'open url navigate webpage browser',
  schema: browserOpenSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const BROWSER_SNAPSHOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_snapshot',
  domain: 'browser',
  description: 'Read page ARIA tree with refs (r<rev>:e<N>).',
  guidance:
    'Always pass the latest r<rev>:e<N> ref from browser_snapshot to browser_act. Re-snapshot after navigation or DOM changes.',
  searchAlias: 'snapshot inspect page dom accessibility elements refs',
  schema: browserSnapshotSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const BROWSER_ACT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_act',
  domain: 'browser',
  description: 'Interact with browser page via ref or selector.',
  guidance:
    'Prefer snapshot ref (r<rev>:e<N>) over CSS selector. For password/payment/captcha walls, call browser_handoff instead of entering credentials; avoid repeating wait more than twice on challenge pages.',
  searchAlias: 'click type fill press select scroll hover wait interact browser',
  schema: browserActSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'direct',
});

export const BROWSER_READ_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_read',
  domain: 'browser',
  description:
    'Extract clean readable text from the current browser page with offset pagination (ideal for articles, feeds, and long lists).',
  searchAlias: 'read page article text feed extract content browser',
  schema: browserReadSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BROWSER_SCREENSHOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_screenshot',
  domain: 'browser',
  description: 'Capture a PNG screenshot of the current browser page and store it as a managed TideHand attachment.',
  searchAlias: 'screenshot capture image visual browser',
  schema: browserScreenshotSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BROWSER_TABS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_tabs',
  domain: 'browser',
  description:
    'List, switch, create, close (single tabId or batch tabIds), reload, or navigate back/forward across tabs in the current browser profile.',
  searchAlias: 'tabs back forward reload switch close browser',
  schema: browserTabsSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BROWSER_DIALOG_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_dialog',
  domain: 'browser',
  description:
    'Inspect recently auto-dismissed alert/confirm/prompt dialogs or configure how the next dialog is handled.',
  searchAlias: 'dialog alert confirm prompt browser',
  schema: browserDialogSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const BROWSER_CONSOLE_NETWORK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_console_network',
  domain: 'browser',
  description:
    'Read recent console messages and network request summaries (status/errors) from the current browser tab.',
  searchAlias: 'console network errors debug logs devtools browser',
  schema: browserConsoleNetworkSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BROWSER_EVALUATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_evaluate',
  domain: 'browser',
  description:
    'Evaluate a bounded JavaScript expression in the current browser tab (blocked on password-tainted pages).',
  searchAlias: 'evaluate javascript js dom query browser',
  schema: browserEvaluateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const BROWSER_HANDOFF_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_handoff',
  domain: 'browser',
  description:
    'Open and focus the built-in browser window so the user can manually sign in, solve a captcha, or confirm a payment, pausing automation until they hand control back.',
  guidance: 'Only available in interactive 1:1 BOT chats. Never use in unattended Flows or scheduled runs.',
  searchAlias: 'handoff takeover manual login captcha payment sign in browser',
  schema: browserHandoffSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BROWSER_UPLOAD_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_upload',
  domain: 'browser',
  description:
    'Upload one or more authorized workspace files into a browser file input (strict path boundary & F10 confirmation).',
  searchAlias: 'upload file input attach browser',
  schema: browserUploadSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const BROWSER_FILL_SECRET_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_fill_secret',
  domain: 'browser',
  description:
    'Inject a stored TideHand Vault secret directly into a browser field without exposing plaintext to the model; activates SecretTaint protection on the tab.',
  guidance:
    'Requires explicit F10 approval showing the target domain and Vault entry name. Never ask the user to paste passwords into chat.',
  searchAlias: 'fill secret password vault credential login browser',
  schema: browserFillSecretSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L3_destructive',
  exposure: 'deferred',
});

export const BROWSER_RUN_SCRIPT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_run_script',
  domain: 'browser',
  description:
    'Run a multi-step batch browser script (<=30 helper steps, <=20s) in an isolated sandbox for fast pagination, list extraction, or multi-click workflows.',
  guidance:
    'Available async helpers inside script: goto(url), snapshot(), read(opts), click(refOrSel), fill(refOrSel, text), press(key), scroll(dir, amount), wait(ms), url(), title(), log(...). Host globals (process/require/fetch) are unavailable.',
  searchAlias: 'run script batch loop paginate scrape extract multi-step browser',
  schema: browserRunScriptSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const BROWSER_EXPORT_PDF_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'browser_export_pdf',
  domain: 'browser',
  description: 'Export the current browser page as a high-fidelity PDF and attach it to this Bot reply or Flow result.',
  searchAlias: 'export pdf print webpage save document browser',
  schema: browserExportPdfSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
});

export const BUILTIN_BROWSER_SPECS: readonly BuiltinToolSpec[] = [
  BROWSER_OPEN_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  BROWSER_ACT_SPEC,
  BROWSER_READ_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_TABS_SPEC,
  BROWSER_DIALOG_SPEC,
  BROWSER_CONSOLE_NETWORK_SPEC,
  BROWSER_EVALUATE_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_UPLOAD_SPEC,
  BROWSER_FILL_SECRET_SPEC,
  BROWSER_RUN_SCRIPT_SPEC,
  BROWSER_EXPORT_PDF_SPEC,
];

export const BUILTIN_BROWSER_TOOL_NAMES = new Set(BUILTIN_BROWSER_SPECS.map((s) => s.name));

/** Legacy F25 tool names kept compatible for existing Flow definitions and historical tests. */
export const LEGACY_BROWSER_TOOL_NAMES = new Set(['browser_navigate', 'browser_click', 'browser_type']);

export function isAnyBrowserToolName(name: string): boolean {
  return BUILTIN_BROWSER_TOOL_NAMES.has(name) || LEGACY_BROWSER_TOOL_NAMES.has(name);
}
