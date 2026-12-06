import type { Data, SystemSegments } from '../../shared/host';
import { splitSystemSegmentsForCache } from '../context/segments';

export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;

export type AnthropicCacheTtl = '5m' | '1h';

export interface AnthropicCacheControl {
  type: 'ephemeral';
  ttl?: '1h';
}

export interface AnthropicTextBlock {
  type: 'text';
  text: string;
  cache_control?: AnthropicCacheControl;
}

export interface BuildAnthropicSystemResult {
  blocks?: AnthropicTextBlock[];
  /** Index of the final cacheable system block (strictly ahead of any volatile suffix). */
  cacheableBlockIndex?: number;
}

function makeCacheControl(ttl?: AnthropicCacheTtl): AnthropicCacheControl {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

function isRecord(value: unknown): value is Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Splits system instructions into ordered Anthropic text blocks along the cacheability boundary:
 * - Block 0 (cacheable): `stable + context` tiers (eligible for `cache_control`)
 * - Block 1 (volatile): `volatile` tier (per-run clock, isolated output directory, runtime tail)
 *
 * Falls back to a single cacheable text block when structured `systemSegments` are not provided.
 */
export function buildAnthropicSystemBlocks(params: {
  systemSegments?: SystemSegments;
  systemText: string;
}): BuildAnthropicSystemResult {
  if (params.systemSegments) {
    const { cacheablePrefix, volatileSuffix } = splitSystemSegmentsForCache(params.systemSegments);
    const blocks: AnthropicTextBlock[] = [];
    let cacheableBlockIndex: number | undefined;
    if (cacheablePrefix.trim().length > 0) {
      cacheableBlockIndex = blocks.length;
      blocks.push({ type: 'text', text: cacheablePrefix });
    }
    if (volatileSuffix.trim().length > 0) {
      blocks.push({ type: 'text', text: volatileSuffix });
    }
    if (blocks.length > 0) {
      return { blocks, cacheableBlockIndex };
    }
  }
  if (params.systemText.trim().length > 0) {
    return {
      blocks: [{ type: 'text', text: params.systemText }],
      cacheableBlockIndex: 0,
    };
  }
  return {};
}

/**
 * Applies up to 4 explicit Anthropic prompt cache breakpoints onto a cloned request payload:
 * 1. Trailing tool definition (when tools are present)
 * 2. Final cacheable system block (strictly excluding volatile system suffix blocks)
 * 3. Up to the last 2 user turns (marking the final text block, promoting string content to a block array)
 */
export function applyAnthropicPromptCaching(
  payload: Data,
  options: {
    enabled: boolean;
    cacheableSystemBlockIndex?: number;
    ttl?: AnthropicCacheTtl;
  },
): { payload: Data; breakpointsApplied: number } {
  if (!options.enabled) {
    return { payload, breakpointsApplied: 0 };
  }

  const cc = makeCacheControl(options.ttl);
  const next: Data = { ...payload };
  let used = 0;

  // 1. Tools tail breakpoint
  if (Array.isArray(payload.tools) && payload.tools.length > 0 && used < MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
    const tools = payload.tools.map((tool) => (isRecord(tool) ? { ...tool } : tool));
    const lastIdx = tools.length - 1;
    const lastTool = tools[lastIdx];
    if (isRecord(lastTool)) {
      tools[lastIdx] = { ...lastTool, cache_control: cc };
      used += 1;
    }
    next.tools = tools;
  }

  // 2. Cacheable system block breakpoint (never placed on volatile suffix blocks)
  if (
    Array.isArray(payload.system) &&
    typeof options.cacheableSystemBlockIndex === 'number' &&
    options.cacheableSystemBlockIndex >= 0 &&
    options.cacheableSystemBlockIndex < payload.system.length &&
    used < MAX_ANTHROPIC_CACHE_BREAKPOINTS
  ) {
    const systemBlocks = payload.system.map((block) => (isRecord(block) ? { ...block } : block));
    const target = systemBlocks[options.cacheableSystemBlockIndex];
    if (isRecord(target)) {
      systemBlocks[options.cacheableSystemBlockIndex] = { ...target, cache_control: cc };
      used += 1;
    }
    next.system = systemBlocks;
  }

  // 3. Up to the last 2 user messages
  if (Array.isArray(payload.messages) && used < MAX_ANTHROPIC_CACHE_BREAKPOINTS) {
    const messages = payload.messages.map((msg) => {
      if (!isRecord(msg)) return msg;
      return {
        ...msg,
        ...(Array.isArray(msg.content)
          ? { content: msg.content.map((part) => (isRecord(part) ? { ...part } : part)) }
          : {}),
      };
    });

    const userIndexes: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (isRecord(msg) && msg.role === 'user') userIndexes.push(i);
    }

    for (const index of userIndexes.slice(-2)) {
      if (used >= MAX_ANTHROPIC_CACHE_BREAKPOINTS) break;
      const msg = messages[index];
      if (!isRecord(msg)) continue;
      if (typeof msg.content === 'string') {
        if (msg.content.trim().length === 0) continue;
        msg.content = [{ type: 'text', text: msg.content, cache_control: cc }];
        used += 1;
      } else if (Array.isArray(msg.content) && msg.content.length > 0) {
        const blocks = msg.content;
        // Pick the LAST cacheable block (including image/document/tool_result or non-empty text)
        // so multimodal `[text, image]` user turns cache both text and high-cost image tokens.
        let targetIdx = -1;
        for (let b = blocks.length - 1; b >= 0; b -= 1) {
          const block = blocks[b];
          if (!isRecord(block)) continue;
          if (block.type === 'text') {
            if (typeof block.text === 'string' && block.text.trim()) {
              targetIdx = b;
              break;
            }
          } else if (block.type === 'image' || block.type === 'document' || block.type === 'tool_result') {
            targetIdx = b;
            break;
          }
        }
        if (targetIdx === -1) targetIdx = blocks.length - 1;
        const targetBlock = blocks[targetIdx];
        if (isRecord(targetBlock)) {
          blocks[targetIdx] = { ...targetBlock, cache_control: cc };
          used += 1;
        }
      }
    }

    next.messages = messages;
  }

  return { payload: next, breakpointsApplied: used };
}

/**
 * Strips all `cache_control` hints from an Anthropic Messages payload while preserving
 * system blocks, messages, and tools (such as native web_search) intact for clean fallback.
 */
export function stripAnthropicCacheControl(payload: Data): Data {
  const next: Data = { ...payload };
  delete next.cache_control;

  if (Array.isArray(payload.system)) {
    next.system = payload.system.map((block) => {
      if (!isRecord(block)) return block;
      const { cache_control: _ignored, ...rest } = block;
      return rest;
    });
  }

  if (Array.isArray(payload.tools)) {
    next.tools = payload.tools.map((tool) => {
      if (!isRecord(tool)) return tool;
      const { cache_control: _ignored, ...rest } = tool;
      return rest;
    });
  }

  if (Array.isArray(payload.messages)) {
    next.messages = payload.messages.map((msg) => {
      if (!isRecord(msg) || !Array.isArray(msg.content)) return msg;
      return {
        ...msg,
        content: msg.content.map((part) => {
          if (!isRecord(part)) return part;
          const { cache_control: _ignored, ...rest } = part;
          return rest;
        }),
      };
    });
  }

  return next;
}
