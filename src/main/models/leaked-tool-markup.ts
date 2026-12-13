import type { A2uiSurfaceBlock, Data } from '../../shared/host';
import { compileInteractiveCard } from '../policy/interactive-card';

export const ALLOWLISTED_RECOVERABLE_UI_TOOL = 'render_interactive_card';

export interface LeakedToolMarkupEvent {
  readonly toolName: string;
  readonly bytesStripped: number;
  readonly recoveredCard: boolean;
}

export interface LeakedToolMarkupOptions {
  /** Tool names exposed in the current run; naked `<invoke>` / `<tool_call>` blocks only strip when matching one of these or containing MiniMax leak delimiters. */
  readonly exposedToolNames?: ReadonlySet<string>;
  readonly onRecoveredCard?: (block: A2uiSurfaceBlock) => void;
  readonly onStripped?: (event: LeakedToolMarkupEvent) => void;
}

const MINIMAX_DELIM_LOWER = ']<]minimax[>[';
const MINIMAX_DELIM_RE = /\]<\]minimax\[>\[/gu;
const MINIMAX_OPEN_RE = /<minimax:tool_call\b[^>]*>/iu;
const INVOKE_OPEN_RE = /<invoke\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>/iu;
const GENERIC_TOOL_CALL_OPEN_RE = /<tool_call\b[^>]*>/iu;
const TRAILING_NOISE_RE = /^(?:\s*\]<\]minimax\[>\[|\s*<\/invoke>|\s*<\/tool_call>|\s*<\/minimax:tool_call>)+/iu;
const JSON_NAME_FIELD_RE = /"name"\s*:\s*"([^"]+)"/u;

const MAX_BUFFERED_LEAK_BYTES = 48_000;
const MAX_OPEN_TAG_BYTES = 256;
const MAX_POST_OPEN_WHITESPACE = 32;

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(lt|gt|quot|apos|amp);/gu, (_, ent: string) =>
    ent === 'lt' ? '<' : ent === 'gt' ? '>' : ent === 'quot' ? '"' : ent === 'apos' ? "'" : '&',
  );
}

function stripMiniMaxNoise(raw: string): string {
  return raw.replace(MINIMAX_DELIM_RE, '').trim();
}

function extractFirstTagText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'iu').exec(xml);
  const cleaned = match ? decodeXmlEntities(stripMiniMaxNoise(match[1] ?? '')) : '';
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractAllTagBodies(xml: string, tag: string): string[] {
  const out: string[] = [];
  const lower = xml.toLowerCase();
  const openToken = `<${tag}`;
  const closeToken = `</${tag}>`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start < 0) break;
    const afterName = xml[start + openToken.length];
    if (afterName && !/[\s>/]/u.test(afterName)) {
      cursor = start + openToken.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start + openToken.length);
    if (openEnd < 0) break;
    // Depth-aware scan for nested `<item>` tags (e.g. `<fields><item>...<options><item>...</item></options></item></fields>`).
    let depth = 1;
    let scan = openEnd + 1;
    let closeStart = -1;
    while (scan < xml.length && depth > 0) {
      const nextOpen = lower.indexOf(openToken, scan);
      const nextClose = lower.indexOf(closeToken, scan);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const ch = xml[nextOpen + openToken.length];
        if (!ch || /[\s>/]/u.test(ch)) depth += 1;
        scan = nextOpen + openToken.length;
      } else {
        depth -= 1;
        if (depth === 0) closeStart = nextClose;
        else scan = nextClose + closeToken.length;
      }
    }
    if (closeStart < 0) break;
    out.push(xml.slice(openEnd + 1, closeStart));
    cursor = closeStart + closeToken.length;
  }
  return out;
}

function parseParameterTags(xml: string): Data | undefined {
  const result: Data = {};
  let matched = false;
  for (const match of xml.matchAll(/<parameter\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/giu)) {
    matched = true;
    const key = match[1]!.trim();
    const rawVal = decodeXmlEntities(stripMiniMaxNoise(match[2] ?? ''));
    if (!key) continue;
    if (rawVal.startsWith('{') || rawVal.startsWith('[')) {
      try {
        result[key] = JSON.parse(rawVal);
        continue;
      } catch {
        // Keep raw string below.
      }
    }
    result[key] = rawVal === 'true' ? true : rawVal === 'false' ? false : rawVal;
  }
  return matched ? result : undefined;
}

function parseLeakedInteractiveCardPayload(inner: string): Data | undefined {
  const cleaned = stripMiniMaxNoise(inner);
  // 1. JSON payload inside `<tool_call>` or `<invoke>`
  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const nested = parsed.arguments;
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          return nested as Data;
        }
        return parsed as Data;
      }
    } catch {
      // Fall through to XML extraction.
    }
  }

  // 2. `<parameter name="title">...</parameter>` style
  const paramMap = parseParameterTags(cleaned);
  if (paramMap && typeof paramMap.title === 'string') {
    return paramMap;
  }

  // 3. Direct MiniMax XML tags (`<title>`, `<description>`, `<fields><item>...</item></fields>`, `<actions><item>...</item></actions>`)
  const title = extractFirstTagText(cleaned, 'title');
  if (!title) return undefined;
  const description = extractFirstTagText(cleaned, 'description');
  const fields: Data[] = [];
  for (const itemXml of extractAllTagBodies(extractAllTagBodies(cleaned, 'fields')[0] ?? '', 'item')) {
    const [id, type, label] = [
      extractFirstTagText(itemXml, 'id'),
      extractFirstTagText(itemXml, 'type'),
      extractFirstTagText(itemXml, 'label'),
    ];
    if (!id || !type || !label) continue;
    const placeholder = extractFirstTagText(itemXml, 'placeholder');
    const reqStr = extractFirstTagText(itemXml, 'required');
    const required = reqStr ? reqStr.toLowerCase() === 'true' : undefined;
    const defaultRaw = extractFirstTagText(itemXml, 'defaultValue');
    const options = extractAllTagBodies(extractAllTagBodies(itemXml, 'options')[0] ?? '', 'item').flatMap((optXml) => {
      const value = extractFirstTagText(optXml, 'value');
      if (!value) return [];
      const optLabel = extractFirstTagText(optXml, 'label');
      return [optLabel ? { value, label: optLabel } : { value }];
    });
    fields.push({
      id,
      type,
      label,
      ...(placeholder ? { placeholder } : {}),
      ...(required !== undefined ? { required } : {}),
      ...(defaultRaw !== undefined ? { defaultValue: defaultRaw } : {}),
      ...(options.length > 0 ? { options } : {}),
    });
  }

  const actions = extractAllTagBodies(extractAllTagBodies(cleaned, 'actions')[0] ?? '', 'item').flatMap((actXml) => {
    const id = extractFirstTagText(actXml, 'id');
    const label = extractFirstTagText(actXml, 'label');
    if (!id || !label) return [];
    const style = extractFirstTagText(actXml, 'style');
    return [{ id, label, ...(style ? { style } : {}) }];
  });

  return {
    title,
    ...(description ? { description } : {}),
    ...(fields.length > 0 ? { fields } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}

function tryRecoverInteractiveCard(toolName: string, inner: string): A2uiSurfaceBlock | undefined {
  if (toolName !== ALLOWLISTED_RECOVERABLE_UI_TOOL) return undefined;
  const payload = parseLeakedInteractiveCardPayload(inner);
  if (!payload) return undefined;
  try {
    return compileInteractiveCard(payload).block;
  } catch {
    return undefined;
  }
}

function extractToolNameFromBlock(block: string): { toolName: string; inner: string; hasMiniMaxMarker: boolean } {
  const hasMiniMaxMarker = MINIMAX_OPEN_RE.test(block) || /\]<\]minimax\[>\[/iu.test(block);
  const invokeMatch = INVOKE_OPEN_RE.exec(block);
  if (invokeMatch) {
    const toolName = invokeMatch[1]!.trim();
    const afterOpen = block.slice(invokeMatch.index + invokeMatch[0].length);
    const closeIdx = afterOpen.toLowerCase().lastIndexOf('</invoke>');
    const inner = closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : afterOpen;
    return { toolName, inner, hasMiniMaxMarker };
  }
  const openTag = MINIMAX_OPEN_RE.exec(block) ?? GENERIC_TOOL_CALL_OPEN_RE.exec(block);
  if (openTag) {
    const afterOpen = block.slice(openTag.index + openTag[0].length);
    const closeIdx = afterOpen.toLowerCase().search(/<\/(?:minimax:tool_call|tool_call)>/u);
    const inner = closeIdx >= 0 ? afterOpen.slice(0, closeIdx) : afterOpen;
    const trimmed = stripMiniMaxNoise(inner);
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.name === 'string' && parsed.name.trim()) {
          return { toolName: parsed.name.trim(), inner: trimmed, hasMiniMaxMarker };
        }
      } catch {
        // Not valid JSON.
      }
    }
    return { toolName: 'unknown', inner, hasMiniMaxMarker };
  }
  return { toolName: 'unknown', inner: block, hasMiniMaxMarker };
}

function shouldStripCandidateBlock(
  info: { toolName: string; hasMiniMaxMarker: boolean },
  exposedToolNames?: ReadonlySet<string>,
): boolean {
  if (info.hasMiniMaxMarker) return true;
  if (!exposedToolNames || exposedToolNames.size === 0) return false;
  return info.toolName !== 'unknown' && exposedToolNames.has(info.toolName);
}

/**
 * Finds the earliest start index of a potential leaked tool markup block outside
 * Markdown fenced code blocks and inline code spans.
 */
function findLeakStartOutsideCode(
  text: string,
  state: { inFence: boolean; fenceChar: string; fenceLen: number; atLineStart: boolean; inlineTickLen: number },
): number {
  const lower = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (state.atLineStart) {
      let ws = i;
      while (ws < text.length && text[ws] === ' ' && ws - i < 3) ws += 1;
      const fenceCh = text[ws];
      if (fenceCh === '`' || fenceCh === '~') {
        let end = ws;
        while (end < text.length && text[end] === fenceCh) end += 1;
        const len = end - ws;
        if (len >= 3) {
          if (!state.inFence) {
            state.inFence = true;
            state.fenceChar = fenceCh;
            state.fenceLen = len;
            state.inlineTickLen = 0;
          } else if (state.fenceChar === fenceCh && len >= state.fenceLen) {
            const nl = text.indexOf('\n', end);
            const rest = (nl >= 0 ? text.slice(end, nl) : text.slice(end)).trim();
            if (rest.length === 0) {
              state.inFence = false;
              state.fenceChar = '';
              state.fenceLen = 0;
            }
          }
          const nl = text.indexOf('\n', end);
          if (nl < 0) return -1;
          i = nl + 1;
          state.atLineStart = true;
          continue;
        }
      }
      state.atLineStart = false;
    }

    if (ch === '\n') {
      state.atLineStart = true;
      i += 1;
      continue;
    }

    if (state.inFence) {
      i += 1;
      continue;
    }

    if (ch === '`') {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === '`') tickEnd += 1;
      const tickLen = tickEnd - i;
      if (state.inlineTickLen === 0) {
        state.inlineTickLen = tickLen;
      } else if (tickLen === state.inlineTickLen) {
        state.inlineTickLen = 0;
      }
      i = tickEnd;
      continue;
    }

    if (state.inlineTickLen > 0) {
      i += 1;
      continue;
    }

    if (ch === '<') {
      if (
        lower.startsWith('<minimax:tool_call', i) ||
        lower.startsWith('<invoke ', i) ||
        lower.startsWith('<invoke\t', i) ||
        lower.startsWith('<invoke\n', i) ||
        lower.startsWith('<tool_call>', i) ||
        lower.startsWith('<tool_call ', i)
      ) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

const TRIGGER_PREFIXES = ['<minimax:tool_call', '<invoke ', '<invoke\t', '<invoke\n', '<tool_call>', '<tool_call '];

function trailingPartialTriggerLength(text: string): number {
  const maxCheck = Math.min(text.length, 20);
  const tail = text.slice(text.length - maxCheck).toLowerCase();
  for (let len = maxCheck; len >= 1; len -= 1) {
    const suffix = tail.slice(tail.length - len);
    if (TRIGGER_PREFIXES.some((prefix) => prefix.startsWith(suffix))) {
      return len;
    }
  }
  return 0;
}

function findBlockCloseEnd(buf: string, isFinal: boolean): number {
  const lower = buf.toLowerCase();
  const closeToken = lower.startsWith('<minimax:tool_call')
    ? '</minimax:tool_call>'
    : lower.startsWith('<tool_call')
      ? '</tool_call>'
      : lower.startsWith('<invoke')
        ? '</invoke>'
        : undefined;
  if (!closeToken) return -1;
  const idx = lower.indexOf(closeToken);
  if (idx < 0) return -1;
  let end = idx + closeToken.length;
  const rest = buf.slice(end);
  if (closeToken === '</invoke>') {
    // If MiniMax delimiter or `</tool_call>` follows immediately, wait for or consume it.
    const restTrimmedLower = rest.trimStart().toLowerCase();
    if (
      (!isFinal && restTrimmedLower.length === 0 && lower.includes(MINIMAX_DELIM_LOWER)) ||
      (restTrimmedLower.length > 0 &&
        (']<]minimax[>[</tool_call>'.startsWith(restTrimmedLower) || '</tool_call>'.startsWith(restTrimmedLower)) &&
        !restTrimmedLower.includes('</tool_call>'))
    ) {
      return -1;
    }
  }
  const trailing = TRAILING_NOISE_RE.exec(rest);
  if (trailing) end += trailing[0].length;
  return end;
}

const NESTED_TOOL_CALL_TRIGGERS = ['<minimax:tool_call', '<invoke ', '<invoke\t', '<invoke\n'];

function matchesPrefixOrStart(text: string, prefix: string): boolean {
  return text.startsWith(prefix) || (text.length > 0 && prefix.startsWith(text));
}

/**
 * Returns the number of leading bytes that can be safely flushed back to prose when a
 * captured `<invoke ...>` or `<tool_call>` opening tag closes without matching any
 * exposed tool name or MiniMax delimiter (preventing 48 KB stream stalls on ordinary prose).
 */
function canReleaseCapturedPrefix(buf: string, exposedToolNames?: ReadonlySet<string>): number {
  const lower = buf.toLowerCase();
  if (lower.startsWith('<minimax:tool_call')) return 0;

  const openEnd = buf.indexOf('>');
  if (openEnd < 0) {
    return buf.indexOf('<', 1) >= 0 || buf.length > MAX_OPEN_TAG_BYTES ? 1 : 0;
  }

  const openTag = buf.slice(0, openEnd + 1);
  const afterOpen = buf.slice(openEnd + 1);
  const trimmedAfter = afterOpen.trimStart();
  const trimmedAfterLower = trimmedAfter.toLowerCase();
  const maybeMiniMax = matchesPrefixOrStart(trimmedAfterLower, MINIMAX_DELIM_LOWER);

  if (lower.startsWith('<invoke')) {
    const toolName = INVOKE_OPEN_RE.exec(openTag)?.[1]?.trim();
    if (toolName && exposedToolNames?.has(toolName)) return 0;
    if (maybeMiniMax) return 0;
    if (trimmedAfter.length === 0) return afterOpen.length > MAX_POST_OPEN_WHITESPACE ? openEnd + 1 : 0;
    return openEnd + 1;
  }

  if (lower.startsWith('<tool_call')) {
    if (maybeMiniMax) return 0;
    if (trimmedAfter.length === 0) return afterOpen.length > MAX_POST_OPEN_WHITESPACE ? openEnd + 1 : 0;
    if (!exposedToolNames || exposedToolNames.size === 0) {
      return matchesPrefixOrStart(trimmedAfterLower, '<minimax:tool_call') ? 0 : openEnd + 1;
    }
    if (trimmedAfter[0] === '{') {
      const nameMatch = JSON_NAME_FIELD_RE.exec(trimmedAfter);
      if (nameMatch) {
        return exposedToolNames.has(nameMatch[1]!.trim()) ? 0 : openEnd + 1;
      }
      return trimmedAfter.length > MAX_OPEN_TAG_BYTES ? openEnd + 1 : 0;
    }
    if (trimmedAfter[0] === '<') {
      if (!NESTED_TOOL_CALL_TRIGGERS.some((trigger) => matchesPrefixOrStart(trimmedAfterLower, trigger))) {
        return openEnd + 1;
      }
      if (trimmedAfterLower.startsWith('<minimax:tool_call')) return 0;
      return canReleaseCapturedPrefix(trimmedAfter, exposedToolNames) > 0 ? openEnd + 1 : 0;
    }
    return openEnd + 1;
  }

  return 0;
}

export interface LeakedToolMarkupStreamFilter {
  push(chunk: string): string;
  flush(): string;
  reset(): void;
}

/**
 * Stateful streaming filter that intercepts vendor raw XML tool-call leaks
 * (e.g. MiniMax `<invoke ...>]<]minimax[>[...</tool_call>`) outside Markdown
 * code blocks, strips them cleanly from visible prose, and safely recovers ONLY
 * allowlisted `render_interactive_card` payloads via `compileInteractiveCard`.
 */
export function createLeakedToolMarkupStreamFilter(
  options: LeakedToolMarkupOptions = {},
): LeakedToolMarkupStreamFilter {
  let pending = '';
  let capturingBlock = false;
  let codeState = { inFence: false, fenceChar: '', fenceLen: 0, atLineStart: true, inlineTickLen: 0 };
  const allowCardRecovery = Boolean(options.exposedToolNames?.has(ALLOWLISTED_RECOVERABLE_UI_TOOL));

  const emitBlock = (rawBlock: string): string => {
    const info = extractToolNameFromBlock(rawBlock);
    if (!shouldStripCandidateBlock(info, options.exposedToolNames)) {
      return rawBlock;
    }
    const recoveredBlock = allowCardRecovery ? tryRecoverInteractiveCard(info.toolName, info.inner) : undefined;
    if (recoveredBlock) {
      options.onRecoveredCard?.(recoveredBlock);
    }
    options.onStripped?.({
      toolName: info.toolName,
      bytesStripped: rawBlock.length,
      recoveredCard: Boolean(recoveredBlock),
    });
    return '';
  };

  const advanceCodeState = (emitted: string) => {
    findLeakStartOutsideCode(emitted, codeState);
  };

  const drain = (isFinal: boolean): string => {
    let out = '';
    const emitText = (chunk: string) => {
      if (!chunk) return;
      out += chunk;
      advanceCodeState(chunk);
    };
    while (pending.length > 0) {
      if (capturingBlock) {
        const closeEnd = findBlockCloseEnd(pending, isFinal);
        if (closeEnd >= 0) {
          const rawBlock = pending.slice(0, closeEnd);
          pending = pending.slice(closeEnd);
          capturingBlock = false;
          emitText(emitBlock(rawBlock));
          continue;
        }
        const releaseLen = canReleaseCapturedPrefix(pending, options.exposedToolNames);
        if (releaseLen > 0) {
          const released = pending.slice(0, releaseLen);
          pending = pending.slice(releaseLen);
          capturingBlock = false;
          emitText(released);
          continue;
        }
        if (isFinal || pending.length >= MAX_BUFFERED_LEAK_BYTES) {
          const rawBlock = pending;
          pending = '';
          capturingBlock = false;
          emitText(emitBlock(rawBlock));
        }
        break;
      }

      const probeState = { ...codeState };
      const leakIdx = findLeakStartOutsideCode(pending, probeState);
      if (leakIdx >= 0) {
        emitText(pending.slice(0, leakIdx));
        pending = pending.slice(leakIdx);
        capturingBlock = true;
        continue;
      }

      if (isFinal || probeState.inFence || probeState.inlineTickLen > 0) {
        out += pending;
        codeState = probeState;
        pending = '';
        break;
      }

      const holdLen = trailingPartialTriggerLength(pending);
      if (holdLen > 0) {
        emitText(pending.slice(0, pending.length - holdLen));
        pending = pending.slice(pending.length - holdLen);
        break;
      }

      out += pending;
      codeState = probeState;
      pending = '';
      break;
    }
    return out;
  };

  return {
    push(chunk: string): string {
      if (!chunk) return '';
      pending += chunk;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
    reset(): void {
      pending = '';
      capturingBlock = false;
      codeState = { inFence: false, fenceChar: '', fenceLen: 0, atLineStart: true, inlineTickLen: 0 };
    },
  };
}

/**
 * Pure one-shot sanitizer for settled assistant text and tests.
 */
export function sanitizeLeakedToolMarkup(
  text: string,
  options: LeakedToolMarkupOptions = {},
): { text: string; recoveredCards: A2uiSurfaceBlock[]; events: LeakedToolMarkupEvent[] } {
  const recoveredCards: A2uiSurfaceBlock[] = [];
  const events: LeakedToolMarkupEvent[] = [];
  const filter = createLeakedToolMarkupStreamFilter({
    exposedToolNames: options.exposedToolNames,
    onRecoveredCard: (block) => {
      recoveredCards.push(block);
      options.onRecoveredCard?.(block);
    },
    onStripped: (event) => {
      events.push(event);
      options.onStripped?.(event);
    },
  });
  const sanitized = filter.push(text) + filter.flush();
  return { text: sanitized, recoveredCards, events };
}
