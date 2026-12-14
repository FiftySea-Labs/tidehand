/**
 * Built-in presentation tools that render rich inline surfaces inside TideHand conversations.
 */
export const BUILTIN_UI_TOOL_NAMES: ReadonlySet<string> = new Set(['render_html_preview', 'render_interactive_card']);

/**
 * Built-in tools whose invocation decorates, attaches to, or performs turn-closing
 * bookkeeping alongside the assistant's reply rather than acting as an intermediate
 * working/research step. Calling these tools must never sweep preceding prose into
 * `stepNotes`.
 */
export const NON_ARCHIVING_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Inline presentation & attachment surfaces
  ...BUILTIN_UI_TOOL_NAMES,
  'open_settings_link',
  'offer_mobile_actions',
  'attach_file',
  // Turn-closing bookkeeping, memory, proactive delivery & settlement sidecars
  'schedule_set_open_item',
  'propose_memory',
  'review_propose_memory',
  'propose_skill_learning',
  'proactive_emit_feedback',
  'proactive_queue_briefing',
  'schedule_report_no_update',
  'schedule_report_failure',
  'flow_report_no_update',
  'proactive_stay_silent',
]);

const TOOL_NAMESPACE_PREFIXES = [
  'meta.',
  'presentation.',
  'settings.',
  'schedule.',
  'schedules.',
  'memory.',
  'memory_history.',
  'proactive.',
  'skills.',
  'flow.',
  'flows.',
  'flow_bot.',
  'mcp__tidehand__',
  'mcp_tidehand_',
  'mcp_tidehand.',
  'tidehand:',
  'tidehand__',
  'tidehand/',
  'tidehand.',
] as const;

const DELIVERY_PROSE_MIN_LENGTH = 600;
const DELIVERY_PROSE_TABLE_MIN_LENGTH = 500;
const DELIVERY_PROSE_LIST_MIN_LENGTH = 250;
const DELIVERY_PROSE_MIN_LIST_ITEMS = 3;

const MARKDOWN_HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+\S/m;
const MARKDOWN_TABLE_DIVIDER_RE = /^[ \t]{0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|[-:| \t]*$/m;
const MARKDOWN_LIST_ITEM_RE = /^[ \t]{0,3}(?:[-*+•][ \t]+|\d{1,3}(?:[.)][ \t]+|、[ \t]*))\S/gm;
const MARKDOWN_IMAGE_RE = /!\[[^\]\n]*\]\([^)\s]+(?:\s[^)]*)?\)/;
const HTML_IMAGE_RE = /<img(?=[\s/>])[^<>]*\ssrc\s*=\s*["']?[^\s"'<>]+[^<>]*>/i;
const RAW_TOOL_MARKUP_RE = /<(?:invoke|tool_call|minimax:tool_call|function_calls|antml:invoke)\b|\]<\]minimax\[>\[/i;

function stripToolNamespace(raw: string): string {
  let current = raw.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of TOOL_NAMESPACE_PREFIXES) {
      if (current.startsWith(prefix)) {
        current = current.slice(prefix.length);
        changed = true;
        break;
      }
    }
  }
  return current;
}

/**
 * Strips fenced Markdown code blocks (` ``` ` / `~~~`) line-by-line so comments like `# foo`
 * or example tags inside code fences are not misclassified as Markdown headings or raw leaks.
 */
function stripFencedCodeBlocks(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!activeFenceChar) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch) {
        activeFenceChar = openMatch[1]![0] as '`' | '~';
        activeFenceLen = openMatch[1]!.length;
        continue;
      }
      out.push(line);
    } else {
      const closeMatch = activeFenceChar === '`' ? /^(`{3,})[ \t]*$/.exec(trimmed) : /^(~{3,})[ \t]*$/.exec(trimmed);
      if (closeMatch && closeMatch[1]!.length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

/**
 * Strips inline Markdown backtick code spans so technical prose quoting `` `<tool_call>` ``
 * or `` `<invoke>` `` is not mistaken for leaked raw tool-call XML.
 */
function stripInlineCodeSpans(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      const closing = text.indexOf('`'.repeat(tickLen), i + tickLen);
      if (closing !== -1) {
        i = closing + tickLen;
        continue;
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * Collects the harness-exposed aliases (e.g. `tidehand_12`) corresponding to TideHand's
 * non-archiving built-in tools from a controlled MCP tool bridge.
 */
export function collectExposedNonArchivingToolNames(
  bridge?: { exposedNameFor?: (originalName: string) => string | undefined } | null,
): ReadonlySet<string> {
  const exposed = new Set<string>();
  if (!bridge?.exposedNameFor) return exposed;
  for (const canonical of NON_ARCHIVING_TOOL_NAMES) {
    const alias = bridge.exposedNameFor(canonical);
    if (typeof alias === 'string' && alias.trim()) {
      exposed.add(alias.trim());
    }
  }
  return exposed;
}

/**
 * Collects both non-archiving tool aliases and any bridged `tool_call` / `invoke_flow_tool`
 * wrapper aliases from a controlled MCP tool bridge so harnesses can unwrap deferred
 * invocations accurately.
 */
export function collectNonArchivingToolContext(
  bridge?: { exposedNameFor?: (originalName: string) => string | undefined } | null,
): {
  exposedNonArchivingNames: ReadonlySet<string>;
  exposedToolCallNames: ReadonlySet<string>;
} {
  const exposedNonArchivingNames = collectExposedNonArchivingToolNames(bridge);
  const exposedToolCallNames = new Set<string>();
  for (const wrapper of ['tool_call', 'invoke_flow_tool', 'tidehand_run_tool'] as const) {
    const alias = bridge?.exposedNameFor?.(wrapper);
    if (typeof alias === 'string' && alias.trim()) {
      exposedToolCallNames.add(alias.trim());
    }
  }
  return { exposedNonArchivingNames, exposedToolCallNames };
}

/**
 * Returns `true` when `rawName` matches TideHand's deferred `tool_call` (or `invoke_flow_tool`)
 * wrapper (canonical, namespaced, or bridged alias).
 */
export function isToolCallWrapperName(
  rawName: string | undefined,
  exposedToolCallNames?: ReadonlySet<string>,
): boolean {
  if (!rawName || typeof rawName !== 'string') return false;
  const trimmed = rawName.trim();
  if (!trimmed) return false;
  const stripped = stripToolNamespace(trimmed);
  if (stripped === 'tool_call' || stripped === 'invoke_flow_tool' || stripped === 'tidehand_run_tool') return true;
  return Boolean(
    exposedToolCallNames &&
      exposedToolCallNames.size > 0 &&
      (exposedToolCallNames.has(trimmed) || exposedToolCallNames.has(stripped)),
  );
}

/**
 * Returns `true` when `rawName` (and optional tool arguments for `tool_call` / `invoke_flow_tool`
 * wrappers) targets a built-in non-archiving tool whose execution must NOT fold preceding
 * final-answer prose into `stepNotes`.
 */
export function isNonArchivingToolName(
  rawName: string | undefined,
  input?: Record<string, unknown>,
  exposedNonArchivingNames?: ReadonlySet<string>,
  exposedToolCallNames?: ReadonlySet<string>,
): boolean {
  if (!rawName || typeof rawName !== 'string') return false;
  const trimmed = rawName.trim();
  if (!trimmed) return false;
  const stripped = stripToolNamespace(trimmed);
  if (NON_ARCHIVING_TOOL_NAMES.has(trimmed) || NON_ARCHIVING_TOOL_NAMES.has(stripped)) {
    return true;
  }
  if (
    exposedNonArchivingNames &&
    exposedNonArchivingNames.size > 0 &&
    (exposedNonArchivingNames.has(trimmed) || exposedNonArchivingNames.has(stripped))
  ) {
    return true;
  }
  if (isToolCallWrapperName(trimmed, exposedToolCallNames) && input) {
    const wrappedTarget =
      typeof input.name === 'string' && input.name.trim()
        ? input.name.trim()
        : typeof input.toolName === 'string' && input.toolName.trim()
          ? input.toolName.trim()
          : typeof input.tool === 'string' && input.tool.trim()
            ? input.tool.trim()
            : undefined;
    if (wrappedTarget) {
      return isNonArchivingToolName(wrappedTarget, undefined, exposedNonArchivingNames, exposedToolCallNames);
    }
  }
  return false;
}

/**
 * Returns `true` when accumulated assistant text already looks like substantive user-facing
 * delivery prose rather than brief pre-tool working chatter.
 *
 * Calibrated against real multi-step production runs: brief transitional narration stays
 * below these thresholds and continues to fold cleanly into `stepNotes`, while structured
 * reports, multi-section answers, or long prose are protected from mid-reply disappearance.
 */
export function isDeliveryProseText(text: string | undefined): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const proseWithoutFences = stripFencedCodeBlocks(trimmed);
  const proseWithoutCode = stripInlineCodeSpans(proseWithoutFences);
  if (RAW_TOOL_MARKUP_RE.test(proseWithoutCode)) return false;
  if (trimmed.length >= DELIVERY_PROSE_MIN_LENGTH) return true;
  if (MARKDOWN_HEADING_RE.test(proseWithoutFences)) return true;
  if (MARKDOWN_IMAGE_RE.test(proseWithoutFences) || HTML_IMAGE_RE.test(proseWithoutFences)) return true;
  if (trimmed.length >= DELIVERY_PROSE_TABLE_MIN_LENGTH && MARKDOWN_TABLE_DIVIDER_RE.test(proseWithoutFences)) {
    return true;
  }
  if (trimmed.length >= DELIVERY_PROSE_LIST_MIN_LENGTH) {
    const listItems = proseWithoutFences.match(MARKDOWN_LIST_ITEM_RE);
    if ((listItems?.length ?? 0) >= DELIVERY_PROSE_MIN_LIST_ITEMS) return true;
  }
  return false;
}

/**
 * Single authoritative decision predicate shared across `runs.ts` and all model harnesses
 * (Pi, Codex, Claude, ACP) to decide whether accumulated assistant prose before a tool call
 * must be preserved in `run.text` instead of being archived into `stepNotes`.
 */
export function shouldPreserveProseBeforeTool(params: {
  toolName: string | undefined;
  input?: Record<string, unknown>;
  text?: string;
  exposedNonArchivingNames?: ReadonlySet<string>;
  exposedToolCallNames?: ReadonlySet<string>;
}): boolean {
  if (
    isNonArchivingToolName(params.toolName, params.input, params.exposedNonArchivingNames, params.exposedToolCallNames)
  ) {
    return true;
  }
  return isDeliveryProseText(params.text);
}
