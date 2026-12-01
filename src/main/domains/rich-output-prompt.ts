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
  '- Markdown: GFM tables, syntax-highlighted code, KaTeX math ($...$ / $$...$$), and ```mermaid diagrams.',
  '- Interactive HTML/SVG preview: call render_html_preview (offline zero-egress sandbox, inline CSS/SVG/JS, --th-* theme vars, no external URLs); if unavailable, fall back to ```html-preview or ```svg-preview.',
  '- Interactive cards: call render_interactive_card for structured choices, multi-field forms, or explicit confirmations (never ask for passwords, keys, or tokens); if unavailable, use ```a2ui or concise Markdown.',
  '- Restraint: default to plain Markdown for ordinary Q&A; never add decorative cards/previews or repeat their content in prose.',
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
