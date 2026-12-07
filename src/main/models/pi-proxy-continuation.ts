import type { ModelProtocol } from '../../shared/provider-presets';
import type { Data } from '../../shared/host';
import { record, str } from './types';

/**
 * Normalizes Pi tool call identifiers across wire protocols.
 * For `openai-responses`, Pi encodes composite `call_id|item_id` identifiers when
 * invoking `/tool`, while subsequent `function_call_output` items reference only `call_id`.
 */
export function normalizePiToolCallId(rawId: string, protocol: ModelProtocol): string {
  if (protocol !== 'openai-responses') return rawId;
  const sep = rawId.indexOf('|');
  return sep > 0 ? rawId.slice(0, sep) : rawId;
}

function stripBlockCacheControl(block: Data): Data {
  if (!('cache_control' in block)) return block;
  const { cache_control: _ignored, ...rest } = block;
  return rest;
}

function sanitizeAnthropicAssistantBlocks(
  content: readonly unknown[],
  allowedToolCallIds: ReadonlySet<string>,
): { blocks: Data[]; toolUseIds: string[] } | undefined {
  const blocks: Data[] = [];
  const toolUseIds: string[] = [];
  for (const part of content) {
    const rec = stripBlockCacheControl(record(part));
    const blockType = str(rec.type);
    if (blockType === 'tool_use') {
      const callId = str(rec.id);
      const name = str(rec.name);
      if (!callId || !name || !allowedToolCallIds.has(callId)) return undefined;
      toolUseIds.push(callId);
      blocks.push(rec);
    } else if (blockType === 'thinking') {
      // Drop unsigned thinking blocks so Anthropic never rejects the continuation with HTTP 400.
      if (typeof rec.signature === 'string' && rec.signature.length > 0 && typeof rec.thinking === 'string') {
        blocks.push(rec);
      }
    } else if (blockType === 'redacted_thinking') {
      if (typeof rec.data === 'string' && rec.data.length > 0) {
        blocks.push(rec);
      }
    } else if (blockType === 'text') {
      if (typeof rec.text === 'string' && rec.text.length > 0) {
        blocks.push(rec);
      }
    }
  }
  if (toolUseIds.length === 0) return undefined;
  return { blocks, toolUseIds };
}

function sanitizeAnthropicUserBlocks(
  content: readonly unknown[],
  expectedToolUseIds: ReadonlySet<string>,
  sanitizedLocalErrorContent: ReadonlyMap<string, string>,
): Data[] | undefined {
  const blocks: Data[] = [];
  const matchedIds = new Set<string>();
  for (const part of content) {
    const rec = stripBlockCacheControl(record(part));
    const blockType = str(rec.type);
    if (blockType === 'tool_result') {
      const callId = str(rec.tool_use_id);
      if (!callId || !expectedToolUseIds.has(callId)) continue;
      matchedIds.add(callId);
      const sanitized = sanitizedLocalErrorContent.get(callId);
      blocks.push(sanitized !== undefined ? { ...rec, content: sanitized, is_error: true } : rec);
    } else if (blockType === 'text') {
      if (typeof rec.text === 'string' && rec.text.trim().length > 0) {
        blocks.push(rec);
      }
    }
  }
  for (const expectedId of expectedToolUseIds) {
    if (!matchedIds.has(expectedId)) return undefined;
  }
  return blocks.length > 0 ? blocks : undefined;
}

/**
 * Extracts strictly host-verified Anthropic `(assistant tool_use, user tool_result)`
 * continuation pairs, discarding Pi's initial placeholder user turn and any unverified
 * or unclosed tool calls.
 */
export function buildVerifiedAnthropicContinuation(
  upstreamMessages: readonly Data[],
  allowedToolCallIds: ReadonlySet<string>,
  sanitizedLocalErrorContent: ReadonlyMap<string, string>,
): Data[] {
  const continuation: Data[] = [];
  for (let i = 0; i < upstreamMessages.length; i += 1) {
    const msg = upstreamMessages[i]!;
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    const sanitizedAssistant = sanitizeAnthropicAssistantBlocks(msg.content, allowedToolCallIds);
    if (!sanitizedAssistant) continue;
    const nextMsg = upstreamMessages[i + 1];
    if (!nextMsg || nextMsg.role !== 'user' || !Array.isArray(nextMsg.content)) continue;
    const expectedIds = new Set(sanitizedAssistant.toolUseIds);
    const sanitizedUser = sanitizeAnthropicUserBlocks(nextMsg.content, expectedIds, sanitizedLocalErrorContent);
    if (!sanitizedUser) continue;
    continuation.push(
      { role: 'assistant', content: sanitizedAssistant.blocks },
      { role: 'user', content: sanitizedUser },
    );
    i += 1;
  }
  return continuation;
}
