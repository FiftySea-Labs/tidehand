import type { PromptMessage, ToolDefinition } from '../../shared/host';
import {
  BUILTIN_UI_TOOL_NAMES,
  collectExposedNonArchivingToolNames,
  collectNonArchivingToolContext,
  isNonArchivingToolName,
  isToolCallWrapperName,
} from './step-narration-policy';

export { BUILTIN_UI_TOOL_NAMES, isToolCallWrapperName };

/**
 * Collects the harness-exposed aliases (e.g. `tidehand_12`) corresponding to TideHand's
 * non-archiving built-in tools from a controlled MCP tool bridge.
 *
 * Retained as a compatibility alias for callers importing from `rich-output-prompt.ts`.
 */
export function collectExposedPresentationToolNames(
  bridge?: { exposedNameFor?: (originalName: string) => string | undefined } | null,
): ReadonlySet<string> {
  return collectExposedNonArchivingToolNames(bridge);
}

/**
 * Collects both non-archiving tool aliases and any bridged `tool_call` wrapper alias
 * from a controlled MCP tool bridge so harnesses can unwrap deferred invocations accurately.
 *
 * Retained as a compatibility alias for callers importing from `rich-output-prompt.ts`.
 */
export function collectPresentationToolContext(
  bridge?: { exposedNameFor?: (originalName: string) => string | undefined } | null,
): {
  exposedPresentationNames: ReadonlySet<string>;
  exposedToolCallNames: ReadonlySet<string>;
} {
  const { exposedNonArchivingNames, exposedToolCallNames } = collectNonArchivingToolContext(bridge);
  return {
    exposedPresentationNames: exposedNonArchivingNames,
    exposedToolCallNames,
  };
}

/**
 * Returns `true` when `rawName` (and optional tool arguments for `tool_call` wrappers)
 * targets a built-in non-archiving tool (presentation UI, attachment, or turn-closing
 * bookkeeping sidecar) whose invocation must NOT fold preceding prose into `stepNotes`.
 */
export function isPresentationUiToolName(
  rawName: string | undefined,
  input?: Record<string, unknown>,
  exposedPresentationNames?: ReadonlySet<string>,
  exposedToolCallNames?: ReadonlySet<string>,
): boolean {
  return isNonArchivingToolName(rawName, input, exposedPresentationNames, exposedToolCallNames);
}

/**
 * Compact, high-signal capability guidance injected into interactive BOT chat system prompts.
 * Intentionally kept under 180 tokens to minimize per-turn context overhead while ensuring models
 * discover Markdown/KaTeX/Mermaid, offline HTML preview, and native interactive cards with restraint.
 */
export const BOT_RICH_OUTPUT_PROMPT = [
  'Output capabilities:',
  '- Markdown: GFM tables, code blocks, KaTeX ($...$ / $$...$$), and ```mermaid diagrams.',
  '- HTML/SVG preview: call render_html_preview (offline sandbox, inline CSS/SVG/JS, --th-* vars, no URLs); fallback ```html-preview / ```svg-preview.',
  '- Choice & decision cards: whenever asking the user to pick options, decide items, fill fields, or confirm, call render_interactive_card (non-blocking, up to 12 fields, no secrets) instead of plain numbered option lists; fallback ```a2ui or concise Markdown.',
  '- Restraint: use plain Markdown when no user choice is needed; never repeat card options verbatim.',
].join('\n');

/**
 * Compact rich-output & non-blocking decision-card guidance injected into scheduled
 * BOT runs (`schedule` / `schedule_trial`) so audit/digest reports with items awaiting
 * user decisions attach a native interactive card alongside concise Markdown.
 */
export const BOT_SCHEDULE_RICH_OUTPUT_PROMPT = [
  'Output capabilities (scheduled report):',
  '- Markdown: GFM tables, code blocks, KaTeX, and ```mermaid diagrams; call render_html_preview for helpful visual reports.',
  '- Decision cards: whenever your report ends with options or items needing user decisions, call render_interactive_card (non-blocking, up to 12 single_select/multi_select/toggle/text fields, no secrets) instead of plain numbered lists. Omit when nothing needs a decision.',
].join('\n');

/**
 * Single-line runtime note appended by dispatch when an external harness or tool-less model
 * strips TideHand's built-in UI tools so the model cleanly falls back to fenced blocks or Markdown.
 */
export const HARNESS_NO_UI_TOOLS_FALLBACK_NOTE =
  'Runtime note: Built-in UI tools (render_html_preview, render_interactive_card) are unavailable on this model runtime; use ```html-preview / ```svg-preview or ```a2ui fenced blocks when genuinely helpful, or answer concisely in Markdown.';

/**
 * Appends `HARNESS_NO_UI_TOOLS_FALLBACK_NOTE` to a cloned message list only when built-in UI tools
 * were prepared for the turn but stripped by the chosen runtime/model.
 */
export function applyNoUiToolsFallback(
  messages: PromptMessage[],
  preparedTools: ToolDefinition[] | undefined,
  activeTools: ToolDefinition[],
): PromptMessage[] {
  if (!preparedTools?.some((tool) => BUILTIN_UI_TOOL_NAMES.has(tool.name))) return messages;
  const activeNames = new Set(activeTools.map((tool) => tool.name));
  const stripped = preparedTools.some((tool) => BUILTIN_UI_TOOL_NAMES.has(tool.name) && !activeNames.has(tool.name));
  if (!stripped) return messages;

  const firstSystemIndex = messages.findIndex((message) => message.role === 'system');
  if (firstSystemIndex === -1) {
    return [{ role: 'system', content: HARNESS_NO_UI_TOOLS_FALLBACK_NOTE }, ...messages];
  }
  const target = messages[firstSystemIndex]!;
  if (target.content.includes(HARNESS_NO_UI_TOOLS_FALLBACK_NOTE)) return messages;
  return messages.map((message, index) =>
    index === firstSystemIndex
      ? { ...message, content: `${message.content}\n\n${HARNESS_NO_UI_TOOLS_FALLBACK_NOTE}` }
      : message,
  );
}
