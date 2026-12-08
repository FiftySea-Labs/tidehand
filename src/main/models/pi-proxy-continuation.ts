import type { ModelProtocol } from '../../shared/provider-presets';
import type { Data } from '../../shared/host';
import { record, str } from './types';

const MAX_AUTHORIZED_STEERS = 32;
const TURN_BOUNDARY_MARKER = '[tidehand-turn]';

function isTurnBoundaryItem(item: Data, kind: 'chat' | 'responses' | 'gemini'): boolean {
  if (item.role !== 'user') return false;
  if (kind === 'responses' && item.type !== undefined && item.type !== 'message') return false;
  if (kind === 'gemini') {
    const text = extractPureGeminiUserText(item);
    return text !== undefined && text.trim() === TURN_BOUNDARY_MARKER;
  }
  const text = extractPureUserMessageText(item);
  return text !== undefined && text.trim() === TURN_BOUNDARY_MARKER;
}

/**
 * Slices Pi's replayed conversation array strictly to items after the last
 * `[tidehand-turn]` user boundary so persisted prior-turn `.jsonl` entries
 * can never bleed into current-turn continuations or sequence counters.
 */
export function sliceAfterLastTurnBoundary(
  items: readonly Data[],
  kind: 'chat' | 'responses' | 'gemini',
): { items: Data[]; sliced: boolean } {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (isTurnBoundaryItem(items[i]!, kind)) {
      return { items: items.slice(i + 1), sliced: true };
    }
  }
  return { items: [...items], sliced: false };
}

interface AuthorizedSteerEntry {
  readonly text: string;
  readonly normalized: string;
  consumed: boolean;
  revoked: boolean;
}

function isResponsesProtocol(protocol: ModelProtocol): boolean {
  return protocol === 'openai-responses' || protocol === 'azure-openai-responses';
}

export interface AuthorizedSteerMatch {
  readonly messageSteerByIndex: ReadonlyMap<number, string>;
  readonly responsesSteerByIndex: ReadonlyMap<number, string>;
  readonly anthropicToolResultSteersByIndex: ReadonlyMap<number, readonly string[]>;
  readonly geminiSteerByIndex: ReadonlyMap<number, string>;
  readonly hasNewSteer: boolean;
  markConsumed(): void;
}

export interface AuthorizedSteerLedger {
  authorize(content: string): (() => void) | undefined;
  matchContinuation(params: {
    protocol: ModelProtocol;
    upstreamMessages: readonly Data[];
    upstreamResponsesItems: readonly Data[];
    upstreamGeminiContents?: readonly Data[];
    slicedAfterTurnBoundary?: boolean;
  }): AuthorizedSteerMatch;
}

function extractPureUserMessageText(message: Data): string | undefined {
  if (message.role !== 'user') return undefined;
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content) && message.content.length > 0) {
    const texts: string[] = [];
    for (const part of message.content) {
      const rec = record(part);
      const partType = str(rec.type);
      if ((partType === 'text' || partType === 'input_text') && typeof rec.text === 'string') {
        texts.push(rec.text);
      } else {
        return undefined;
      }
    }
    return texts.join('\n');
  }
  return undefined;
}

function extractAnthropicToolResultInlineTexts(message: Data): string[] {
  if (message.role !== 'user' || !Array.isArray(message.content)) return [];
  let hasToolResult = false;
  const texts: string[] = [];
  for (const part of message.content) {
    const rec = record(part);
    const partType = str(rec.type);
    if (partType === 'tool_result') {
      hasToolResult = true;
    } else if (partType === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      texts.push(rec.text);
    }
  }
  return hasToolResult ? texts : [];
}

function extractPureResponsesUserText(item: Data): string | undefined {
  if (item.role !== 'user') return undefined;
  if (item.type !== undefined && item.type !== 'message') return undefined;
  return extractPureUserMessageText(item);
}

function extractPureGeminiUserText(item: Data): string | undefined {
  if (item.role !== 'user' || !Array.isArray(item.parts) || item.parts.length === 0) return undefined;
  const texts: string[] = [];
  for (const part of item.parts) {
    const rec = record(part);
    if (
      typeof rec.text === 'string' &&
      rec.functionCall === undefined &&
      rec.functionResponse === undefined &&
      rec.inlineData === undefined &&
      rec.fileData === undefined
    ) {
      texts.push(rec.text);
    } else {
      return undefined;
    }
  }
  return texts.join('\n');
}

/**
 * Tracks host-authorized mid-run steered user messages in FIFO order across all three
 * Pi proxy wire protocols while ensuring Pi's initial placeholder prompt is never matched.
 */
export function createAuthorizedSteerLedger(initialPromptPlaceholder: string): AuthorizedSteerLedger {
  const entries: AuthorizedSteerEntry[] = [];
  const placeholderTrimmed = initialPromptPlaceholder.trim();

  return {
    authorize(content: string): (() => void) | undefined {
      const normalized = content.trim();
      if (!normalized) return undefined;
      if (entries.length >= MAX_AUTHORIZED_STEERS) {
        const consumedIdx = entries.findIndex((entry) => entry.consumed);
        if (consumedIdx >= 0) {
          entries.splice(consumedIdx, 1);
        } else {
          return undefined;
        }
      }
      const entry: AuthorizedSteerEntry = {
        text: content,
        normalized,
        consumed: false,
        revoked: false,
      };
      entries.push(entry);
      return () => {
        if (entry.revoked || entry.consumed) return;
        entry.revoked = true;
        const idx = entries.indexOf(entry);
        if (idx >= 0) entries.splice(idx, 1);
      };
    },
    matchContinuation({
      protocol,
      upstreamMessages,
      upstreamResponsesItems,
      upstreamGeminiContents = [],
      slicedAfterTurnBoundary = false,
    }): AuthorizedSteerMatch {
      const messageSteerByIndex = new Map<number, string>();
      const responsesSteerByIndex = new Map<number, string>();
      const anthropicToolResultSteersByIndex = new Map<number, readonly string[]>();
      const geminiSteerByIndex = new Map<number, string>();
      const newlyMatched: AuthorizedSteerEntry[] = [];
      if (entries.length > 0) {
        let steerCursor = 0;
        const matchNext = (rawText: string): string | undefined => {
          const normalized = rawText.trim();
          if (!normalized || normalized === placeholderTrimmed) return undefined;
          const activeEntries: Array<{ idx: number; entry: AuthorizedSteerEntry }> = [];
          for (let k = steerCursor; k < entries.length; k += 1) {
            const candidate = entries[k]!;
            if (!candidate.revoked) activeEntries.push({ idx: k, entry: candidate });
          }
          for (let start = 0; start < activeEntries.length; start += 1) {
            const first = activeEntries[start]!;
            if (first.entry.normalized === normalized) {
              steerCursor = first.idx + 1;
              if (!first.entry.consumed) {
                newlyMatched.push(first.entry);
              }
              return first.entry.text;
            }
            if (!normalized.startsWith(first.entry.normalized)) continue;
            for (const sep of ['\n', '\n\n'] as const) {
              const matchedBatch: AuthorizedSteerEntry[] = [first.entry];
              for (let end = start + 1; end < activeEntries.length; end += 1) {
                const nextItem = activeEntries[end]!;
                matchedBatch.push(nextItem.entry);
                const combinedNorm = matchedBatch.map((item) => item.normalized).join(sep);
                const combinedRaw = matchedBatch
                  .map((item) => item.text)
                  .join(sep)
                  .trim();
                if (combinedNorm === normalized || combinedRaw === normalized) {
                  steerCursor = nextItem.idx + 1;
                  for (const item of matchedBatch) {
                    if (!item.consumed) newlyMatched.push(item);
                  }
                  return combinedRaw === normalized ? matchedBatch.map((item) => item.text).join(sep) : combinedNorm;
                }
                if (Math.min(combinedNorm.length, combinedRaw.length) >= normalized.length) {
                  break;
                }
              }
            }
          }
          return undefined;
        };
        if (isResponsesProtocol(protocol)) {
          const startIdx = slicedAfterTurnBoundary
            ? 0
            : upstreamResponsesItems.findIndex(
                (item) => item.role === 'user' && (item.type === undefined || item.type === 'message'),
              ) + 1;
          if (slicedAfterTurnBoundary || startIdx > 0) {
            for (let idx = startIdx; idx < upstreamResponsesItems.length; idx += 1) {
              const text = extractPureResponsesUserText(upstreamResponsesItems[idx]!);
              if (text === undefined) continue;
              const matched = matchNext(text);
              if (matched !== undefined) responsesSteerByIndex.set(idx, matched);
            }
          }
        } else if (protocol === 'google-generative-ai') {
          const startIdx = slicedAfterTurnBoundary
            ? 0
            : upstreamGeminiContents.findIndex((item) => item.role === 'user') + 1;
          if (slicedAfterTurnBoundary || startIdx > 0) {
            for (let idx = startIdx; idx < upstreamGeminiContents.length; idx += 1) {
              const text = extractPureGeminiUserText(upstreamGeminiContents[idx]!);
              if (text === undefined) continue;
              const matched = matchNext(text);
              if (matched !== undefined) geminiSteerByIndex.set(idx, matched);
            }
          }
        } else {
          const startIdx = slicedAfterTurnBoundary
            ? 0
            : upstreamMessages.findIndex((message) => message.role === 'user') + 1;
          if (slicedAfterTurnBoundary || startIdx > 0) {
            for (let idx = startIdx; idx < upstreamMessages.length; idx += 1) {
              const message = upstreamMessages[idx]!;
              const pureText = extractPureUserMessageText(message);
              if (pureText !== undefined) {
                const matched = matchNext(pureText);
                if (matched !== undefined) messageSteerByIndex.set(idx, matched);
                continue;
              }
              if (protocol === 'anthropic-messages') {
                const matchedInline: string[] = [];
                for (const inlineText of extractAnthropicToolResultInlineTexts(message)) {
                  const matched = matchNext(inlineText);
                  if (matched !== undefined) matchedInline.push(matched);
                }
                if (matchedInline.length > 0) {
                  anthropicToolResultSteersByIndex.set(idx, matchedInline);
                }
              }
            }
          }
        }
      }
      return {
        messageSteerByIndex,
        responsesSteerByIndex,
        anthropicToolResultSteersByIndex,
        geminiSteerByIndex,
        hasNewSteer: newlyMatched.length > 0,
        markConsumed() {
          for (const entry of newlyMatched) {
            entry.consumed = true;
          }
        },
      };
    },
  };
}

/**
 * Normalizes Pi tool call identifiers across wire protocols.
 * For `openai-responses` and `azure-openai-responses`, Pi encodes composite `call_id|item_id`
 * identifiers when invoking `/tool`, while subsequent `function_call_output` items reference only `call_id`.
 */
export function normalizePiToolCallId(rawId: string, protocol: ModelProtocol): string {
  if (!isResponsesProtocol(protocol)) return rawId;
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
  authorizedInlineTexts?: readonly string[],
): Data[] | undefined {
  const blocks: Data[] = [];
  const matchedIds = new Set<string>();
  let inlineCursor = 0;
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
      if (
        typeof rec.text === 'string' &&
        authorizedInlineTexts &&
        inlineCursor < authorizedInlineTexts.length &&
        rec.text.trim() === authorizedInlineTexts[inlineCursor]!.trim()
      ) {
        blocks.push({ type: 'text', text: authorizedInlineTexts[inlineCursor]! });
        inlineCursor += 1;
      }
    }
  }
  for (const expectedId of expectedToolUseIds) {
    if (!matchedIds.has(expectedId)) return undefined;
  }
  return blocks.length > 0 ? blocks : undefined;
}

function sanitizeAnthropicAssistantTextOnlyBlocks(content: unknown): Data[] | undefined {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const blocks: Data[] = [];
  for (const part of content) {
    const rec = stripBlockCacheControl(record(part));
    const blockType = str(rec.type);
    if (blockType === 'tool_use') {
      // Tool-use turns must pass the verified tool pair path, never the text-only steer path.
      return undefined;
    }
    if (blockType === 'thinking') {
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
  return blocks.length > 0 ? blocks : undefined;
}

/**
 * Extracts strictly host-verified Anthropic `(assistant tool_use, user tool_result)`
 * continuation pairs and host-authorized steered user turns, discarding Pi's initial
 * placeholder user turn and any unverified or unclosed tool calls.
 */
export function buildVerifiedAnthropicContinuation(
  upstreamMessages: readonly Data[],
  allowedToolCallIds: ReadonlySet<string>,
  sanitizedLocalErrorContent: ReadonlyMap<string, string>,
  authorizedSteerByIndex?: ReadonlyMap<number, string>,
  authorizedToolResultSteersByIndex?: ReadonlyMap<number, readonly string[]>,
): Data[] {
  const continuation: Data[] = [];
  for (let i = 0; i < upstreamMessages.length; i += 1) {
    const msg = upstreamMessages[i]!;
    if (msg.role === 'user') {
      const steerText = authorizedSteerByIndex?.get(i);
      if (steerText !== undefined) {
        continuation.push({ role: 'user', content: [{ type: 'text', text: steerText }] });
      }
      continue;
    }
    if (msg.role !== 'assistant') continue;
    if (Array.isArray(msg.content)) {
      const sanitizedAssistant = sanitizeAnthropicAssistantBlocks(msg.content, allowedToolCallIds);
      if (sanitizedAssistant) {
        const nextMsg = upstreamMessages[i + 1];
        if (!nextMsg || nextMsg.role !== 'user' || !Array.isArray(nextMsg.content)) continue;
        const expectedIds = new Set(sanitizedAssistant.toolUseIds);
        const sanitizedUser = sanitizeAnthropicUserBlocks(
          nextMsg.content,
          expectedIds,
          sanitizedLocalErrorContent,
          authorizedToolResultSteersByIndex?.get(i + 1),
        );
        if (!sanitizedUser) continue;
        continuation.push(
          { role: 'assistant', content: sanitizedAssistant.blocks },
          { role: 'user', content: sanitizedUser },
        );
        i += 1;
        continue;
      }
    }
    // Retain a text-only assistant turn when immediately followed by an authorized steered user turn.
    const nextSteerText = authorizedSteerByIndex?.get(i + 1);
    if (nextSteerText !== undefined) {
      const textOnlyAssistant = sanitizeAnthropicAssistantTextOnlyBlocks(msg.content);
      if (textOnlyAssistant) {
        continuation.push(
          { role: 'assistant', content: textOnlyAssistant },
          { role: 'user', content: [{ type: 'text', text: nextSteerText }] },
        );
        i += 1;
      }
    }
  }
  return continuation;
}
