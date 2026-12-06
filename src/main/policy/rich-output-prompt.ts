import type { PromptMessage, ToolDefinition } from '../../shared/host';

/**
 * Built-in presentation tools that render rich inline surfaces inside TideHand conversations.
 */
export const BUILTIN_UI_TOOL_NAMES = new Set(['render_html_preview', 'render_interactive_card']);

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
