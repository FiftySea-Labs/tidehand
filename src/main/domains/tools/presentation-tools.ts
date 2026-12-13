import { z } from 'zod';
import { HostError, type Data, type Execution, type Run } from '../../../shared/host';
import { id } from '../common';
import {
  createElectronOffscreenRenderer,
  DEFAULT_PREVIEW_WIDTH,
  MAX_CONSOLE_LINES,
  MAX_PREVIEW_WIDTH,
  MIN_PREVIEW_WIDTH,
  sanitizeConsoleLines,
  type HtmlOffscreenRenderer,
} from '../html-offscreen-renderer';
import { compileInteractiveCard, RENDER_INTERACTIVE_CARD_TOOL } from '../interactive-card';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from '../tool-registry';

export const MAX_HTML_PREVIEW_BYTES = 512_000;

export const renderHtmlPreviewSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).describe('Preview title.'),
  html: z.string().min(1).describe('Self-contained offline HTML/SVG (<=512 KB).'),
  height: z.number().int().min(120).max(720).optional().describe('Initial height px.'),
});

export const RENDER_HTML_PREVIEW_SPEC = defineBuiltinTool({
  name: 'render_html_preview',
  domain: 'presentation',
  description: 'Render offline HTML/SVG/JS in sandbox iframe.',
  schema: renderHtmlPreviewSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
  maxInputChars: MAX_HTML_PREVIEW_BYTES + 4096,
});

export const htmlPreviewSchema = z.strictObject({
  html: z
    .string()
    .min(1)
    .max(MAX_HTML_PREVIEW_BYTES)
    .describe('Self-contained offline HTML/SVG/CSS/JS to render offscreen (<=512 KB).'),
  width: z
    .number()
    .int()
    .min(MIN_PREVIEW_WIDTH)
    .max(MAX_PREVIEW_WIDTH)
    .optional()
    .describe('Viewport width in pixels (320..1200, default 728).'),
  appearance: z.enum(['light', 'dark']).optional().describe('Emulated color scheme (default light).'),
});

export const HTML_PREVIEW_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'html_preview',
  domain: 'presentation',
  description:
    'Render self-contained HTML offscreen and return a PNG screenshot with layout height and console diagnostics (read-only self-check).',
  searchAlias: 'html_preview screenshot render inspect layout console preview artifact',
  schema: htmlPreviewSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
  maxInputChars: MAX_HTML_PREVIEW_BYTES + 4096,
});

export function supportsInteractiveCard(run: Run): boolean {
  return (
    run.request.executor.kind === 'bot' &&
    (run.request.trigger === 'bot_message' ||
      run.request.trigger === 'schedule' ||
      run.request.trigger === 'schedule_trial')
  );
}

export const RENDER_INTERACTIVE_CARD_SPEC: BuiltinToolSpec = {
  name: RENDER_INTERACTIVE_CARD_TOOL.name,
  domain: 'presentation',
  description: RENDER_INTERACTIVE_CARD_TOOL.description ?? RENDER_INTERACTIVE_CARD_TOOL.name,
  schema: z.record(z.string(), z.unknown()),
  inputSchema: RENDER_INTERACTIVE_CARD_TOOL.inputSchema ?? { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
};

export function executeRenderHtmlPreview(execution: Execution, input: Data, intent: () => void): Data {
  const parsed = parseToolArguments(
    RENDER_HTML_PREVIEW_SPEC.name,
    renderHtmlPreviewSchema,
    input,
    RENDER_HTML_PREVIEW_SPEC.inputSchema,
  );
  if (!parsed.html.trim()) throw new HostError('INVALID_FIELD', { field: 'html' });
  const htmlBytes = Buffer.byteLength(parsed.html, 'utf8');
  if (htmlBytes > MAX_HTML_PREVIEW_BYTES) {
    throw new HostError('ARTIFACT_TOO_LARGE', { maxBytes: MAX_HTML_PREVIEW_BYTES });
  }
  intent();
  execution.recordUiBlock?.({
    id: `html-artifact:${id()}`,
    kind: 'html_artifact',
    title: parsed.title,
    html: parsed.html,
    ...(parsed.height !== undefined ? { height: parsed.height } : {}),
    source: 'tool',
  });
  return { ok: true, rendered: true, title: parsed.title, bytes: htmlBytes };
}

export async function executeHtmlPreview(
  args: Data,
  renderer?: HtmlOffscreenRenderer,
  options?: { signal?: AbortSignal; intent?: () => void },
): Promise<Data> {
  const parsed = parseToolArguments(HTML_PREVIEW_SPEC.name, htmlPreviewSchema, args, HTML_PREVIEW_SPEC.inputSchema);
  if (!parsed.html.trim()) throw new HostError('INVALID_FIELD', { field: 'html' });
  const htmlBytes = Buffer.byteLength(parsed.html, 'utf8');
  if (htmlBytes > MAX_HTML_PREVIEW_BYTES) {
    throw new HostError('ARTIFACT_TOO_LARGE', { maxBytes: MAX_HTML_PREVIEW_BYTES });
  }
  options?.intent?.();
  const activeRenderer = renderer ?? createElectronOffscreenRenderer();
  const captured = await activeRenderer.captureHtmlPreview({
    html: parsed.html,
    width: parsed.width ?? DEFAULT_PREVIEW_WIDTH,
    appearance: parsed.appearance ?? 'light',
    signal: options?.signal,
  });
  const consoleErrors = sanitizeConsoleLines(captured.consoleErrors, MAX_CONSOLE_LINES);
  const consoleWarnings = sanitizeConsoleLines(
    captured.consoleWarnings,
    Math.max(0, MAX_CONSOLE_LINES - consoleErrors.length),
  );
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          width: captured.width,
          contentHeight: captured.contentHeight,
          clipped: captured.clipped,
          consoleErrors,
          consoleWarnings,
        }),
      },
      {
        type: 'image',
        data: captured.pngBuffer.toString('base64'),
        mimeType: 'image/png',
      },
    ],
  };
}

export function executeRenderInteractiveCard(execution: Execution, input: Data, intent: () => void): Data {
  if (!supportsInteractiveCard(execution.run)) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: RENDER_INTERACTIVE_CARD_TOOL.name });
  }
  const compiled = compileInteractiveCard(input);
  intent();
  execution.recordUiBlock?.(compiled.block);
  return {
    ok: true,
    rendered: true,
    blockId: compiled.block.id,
    surfaceId: compiled.block.surfaceId,
    title: compiled.title,
    fieldCount: compiled.fieldCount,
    actionCount: compiled.actionCount,
  };
}
