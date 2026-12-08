import type { Data } from '../../shared/host';

export type McpContentItem = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export type CodexToolContentItem = { type: 'inputText'; text: string } | { type: 'inputImage'; imageUrl: string };

const SAFE_IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/iu;

function isPlainObject(value: unknown): value is Data {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function asValidMcpImageItem(item: unknown): { type: 'image'; data: string; mimeType: string } | undefined {
  if (!isPlainObject(item) || item.type !== 'image') return undefined;
  const data = typeof item.data === 'string' ? item.data.trim() : '';
  const rawMime = typeof item.mimeType === 'string' ? (item.mimeType.split(';', 1)[0]?.trim() ?? '') : '';
  if (!data || !rawMime || !SAFE_IMAGE_MIME_RE.test(rawMime)) return undefined;
  return { type: 'image', data, mimeType: rawMime };
}

/**
 * Extracts MCP-standard `text` and `image` content items when a tool result
 * carries an MCP `content` array containing at least one valid `image` item.
 * Non-image results return `undefined` so callers keep existing JSON payloads intact.
 */
export function extractMcpContentItems(result: unknown): McpContentItem[] | undefined {
  if (!isPlainObject(result) || !Array.isArray(result.content) || result.content.length === 0) {
    return undefined;
  }
  const hasImage = result.content.some((item) => Boolean(asValidMcpImageItem(item)));
  if (!hasImage) return undefined;

  const items: McpContentItem[] = [];
  for (const raw of result.content) {
    const img = asValidMcpImageItem(raw);
    if (img) {
      items.push(img);
      continue;
    }
    if (isPlainObject(raw) && raw.type === 'text' && typeof raw.text === 'string') {
      items.push({ type: 'text', text: raw.text });
      continue;
    }
    items.push({ type: 'text', text: JSON.stringify(raw ?? null) });
  }
  if (result.structuredContent !== undefined) {
    items.push({ type: 'text', text: JSON.stringify(result.structuredContent) });
  }
  return items;
}

/**
 * Formats a TideHand tool result into MCP `tools/call` `result.content` items,
 * passing through native `image` blocks instead of stringifying base64 blobs.
 */
export function formatMcpBridgeContent(result: unknown): McpContentItem[] {
  return extractMcpContentItems(result) ?? [{ type: 'text', text: JSON.stringify(result ?? null) }];
}

/**
 * Formats a TideHand tool result into Codex dynamic tool `contentItems`,
 * emitting `inputImage` data URLs for MCP `image` blocks.
 */
export function formatCodexToolContentItems(result: unknown): CodexToolContentItem[] {
  const mcpItems = extractMcpContentItems(result);
  if (!mcpItems) {
    return [{ type: 'inputText', text: JSON.stringify(result ?? null) }];
  }
  return mcpItems.map((item) =>
    item.type === 'image'
      ? { type: 'inputImage', imageUrl: `data:${item.mimeType};base64,${item.data}` }
      : { type: 'inputText', text: item.text },
  );
}
