/**
 * Pure structured @mention parser and anti-injection transcript formatter
 * for TideHand Multi-BOT Group Chats (P0-B).
 *
 * Wire token format: `@[DisplayName](bot:<botId>)`
 * Fallback: longest-name-first plain `@Name` matching with Unicode boundary checks,
 * rejecting ambiguous hand-typed names rather than broadcasting silently.
 */

import { formatCardActionPromptContent, type MessageCardActionMeta } from '@tidehand/remote-protocol';
import {
  formatMentionToken,
  parseMentionTokens,
  renderMentionDisplayText as renderComposerMentionDisplayText,
  WIRE_MENTION_TOKEN_RE,
} from '@tidehand/composer-kit';

export interface MentionableMember {
  id: string;
  name: string;
}

export interface ParsedGroupMentions {
  mentionedBotIds: string[];
  mentionedAll: boolean;
  ambiguousNames: string[];
}

const ALL_MENTION_RE = /(?:^|[\s,，、;；(（[【])@(?:all|everyone|所有人|全体)(?=$|[\s,，.。!！?？:：;；)）\]】])/iu;

function isWordBeforeAt(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9._%+-]/.test(ch);
}

function isContinuationAfterName(ch: string | undefined, nameEndsWithAsciiWord: boolean): boolean {
  if (!ch) return false;
  if (nameEndsWithAsciiWord) {
    return /[A-Za-z0-9_-]/.test(ch);
  }
  return false;
}

/** Formats a structured wire mention token inserted by composer autocomplete. */
export function formatBotMentionToken(member: MentionableMember): string {
  const safeName = member.name.replace(/[[\]()]/g, '').trim() || member.id;
  return formatMentionToken('bot', member.id, safeName);
}

/** Converts wire mention tokens into clean human-readable `@DisplayName` text for UI display or prompts. */
export function renderMentionDisplayText(raw: string): string {
  return renderComposerMentionDisplayText(raw);
}

/**
 * Parses explicit `@BOT` and `@all` mentions from a group chat message.
 * - Preserves appearance order and deduplicates bot IDs.
 * - Supports structured wire tokens `@[Name](bot:<id>)` first while ignoring non-bot
 *   context tokens (`file`, `dir`, `skill`, `flow`, `session`) so they never trigger
 *   false bot ambiguity errors.
 * - Falls back to plain-text `@Name` matching (longest member name first, case-insensitive).
 * - Reports colliding hand-typed names in `ambiguousNames` instead of guessing.
 */
export function parseGroupMentions(rawText: string, members: readonly MentionableMember[]): ParsedGroupMentions {
  const memberIds = new Set(members.map((m) => m.id));
  const mentioned: string[] = [];
  const seen = new Set<string>();
  const ambiguousNames: string[] = [];
  const ambiguousSeen = new Set<string>();

  // 1. Strip all structured wire tokens first, collecting `bot` and `all` tokens with positions.
  const matchesWithIndex: Array<{ index: number; botId: string }> = [];
  let explicitAllToken = false;
  let stripped = '';
  let lastIdx = 0;
  for (const token of parseMentionTokens(rawText)) {
    stripped += rawText.slice(lastIdx, token.start) + ' '.repeat(token.raw.length);
    lastIdx = token.end;
    if (token.kind === 'bot' && memberIds.has(token.id)) {
      matchesWithIndex.push({ index: token.start, botId: token.id });
    } else if (token.kind === 'all') {
      explicitAllToken = true;
    }
  }
  stripped += rawText.slice(lastIdx);
  // Defensive strip for any remaining malformed/unmatched wire tokens.
  stripped = stripped.replace(WIRE_MENTION_TOKEN_RE, (m) => ' '.repeat(m.length));

  // 2. Check @all / @everyone / @所有人 / @全体 in remaining text.
  const mentionedAll = explicitAllToken || ALL_MENTION_RE.test(stripped);

  // 3. Group eligible members by folded display name for ambiguity detection & longest-first matching.
  const byFoldedName = new Map<string, MentionableMember[]>();
  for (const member of members) {
    const trimmed = member.name.trim();
    if (!trimmed) continue;
    const folded = trimmed.toLocaleLowerCase();
    const bucket = byFoldedName.get(folded) ?? [];
    bucket.push(member);
    byFoldedName.set(folded, bucket);
  }
  const uniqueNames = [...byFoldedName.entries()].sort((a, b) => b[0].length - a[0].length);

  // Scan every '@' in the stripped text (outside wire tokens).
  const lowerStripped = stripped.toLocaleLowerCase();
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] !== '@') continue;
    if (isWordBeforeAt(stripped[i - 1])) continue; // ignore emails like foo@bar.com

    const after = lowerStripped.slice(i + 1);
    for (const [foldedName, group] of uniqueNames) {
      if (!after.startsWith(foldedName)) continue;
      const nextChar = stripped[i + 1 + foldedName.length];
      const asciiEnd = /[A-Za-z0-9]$/.test(foldedName);
      if (isContinuationAfterName(nextChar, asciiEnd)) continue;

      if (group.length > 1) {
        if (!ambiguousSeen.has(foldedName)) {
          ambiguousSeen.add(foldedName);
          ambiguousNames.push(group[0]!.name);
        }
      } else {
        matchesWithIndex.push({ index: i, botId: group[0]!.id });
      }
      i += foldedName.length;
      break;
    }
  }

  matchesWithIndex.sort((a, b) => a.index - b.index);
  for (const item of matchesWithIndex) {
    if (!seen.has(item.botId)) {
      seen.add(item.botId);
      mentioned.push(item.botId);
    }
  }

  if (mentionedAll) {
    for (const member of members) {
      if (!seen.has(member.id)) {
        seen.add(member.id);
        mentioned.push(member.id);
      }
    }
  }

  return {
    mentionedBotIds: mentioned,
    mentionedAll,
    ambiguousNames,
  };
}

/**
 * Strips Markdown regions where `@Name` tokens should never trigger a BOT-to-BOT wakeup:
 * fenced code blocks (```` ``` ```` / `~~~`, including list-indented fences), blockquote lines
 * (`> ...`), inline code spans (`` `...` ``), Markdown link destinations (with optional title),
 * and bare/autolinked HTTP(S) URLs. Replaces stripped spans with spaces so character indices
 * stay aligned with the source string.
 */
export function stripMarkdownForMentionScan(rawText: string): string {
  // 1. Strip fenced code blocks (including indented blocks under lists) and blockquote lines line-by-line.
  const lines = rawText.split('\n');
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (activeFenceChar) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      lines[idx] = ' '.repeat(line.length);
      if (closeMatch && closeMatch[1]![0] === activeFenceChar && closeMatch[1]!.length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (openMatch) {
      const fence = openMatch[1]!;
      const fenceChar = fence[0] as '`' | '~';
      // Backtick info strings cannot contain backticks in CommonMark.
      const rest = line.slice(openMatch[0].length);
      if (fenceChar !== '`' || !rest.includes('`')) {
        activeFenceChar = fenceChar;
        activeFenceLen = fence.length;
        lines[idx] = ' '.repeat(line.length);
        continue;
      }
    }

    // Blockquote lines (`> ...`) often quote earlier messages containing `@BotName`.
    if (/^\s{0,3}>/.test(line)) {
      lines[idx] = ' '.repeat(line.length);
    }
  }

  let out = lines.join('\n');

  // 2. Strip inline code spans (`...`, ``...``, etc.).
  let inlineCleaned = '';
  let i = 0;
  while (i < out.length) {
    if (out[i] === '`') {
      let tickLen = 1;
      while (out[i + tickLen] === '`') tickLen += 1;
      const closingFence = '`'.repeat(tickLen);
      let closeIdx = out.indexOf(closingFence, i + tickLen);
      while (closeIdx !== -1) {
        const beforeOk = out[closeIdx - 1] !== '`';
        const afterOk = out[closeIdx + tickLen] !== '`';
        if (beforeOk && afterOk) break;
        closeIdx = out.indexOf(closingFence, closeIdx + 1);
      }
      if (closeIdx !== -1) {
        const spanEnd = closeIdx + tickLen;
        inlineCleaned += ' '.repeat(spanEnd - i);
        i = spanEnd;
        continue;
      }
      inlineCleaned += closingFence;
      i += tickLen;
      continue;
    }
    inlineCleaned += out[i]!;
    i += 1;
  }
  out = inlineCleaned;

  // 3. Strip Markdown link destinations `](url)` / `](url "title")` (excluding structured wire mention tokens).
  out = out.replace(
    /\]\((?!bot:|file:|dir:|attachment:|skill:|flow:|session:|all\))([^)\s]+(?:\([^)\s]*\)[^)\s]*)*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g,
    (match) => ' '.repeat(match.length),
  );

  // 4. Strip angle-bracket autolinks `<https://...>` and bare HTTP(S) URLs `https://...` so `@handle` inside URLs never triggers.
  out = out.replace(/<https?:\/\/[^>\s]+>/gi, (match) => ' '.repeat(match.length));
  out = out.replace(/https?:\/\/[^\s<>()]+/gi, (match) => ' '.repeat(match.length));

  return out;
}

/**
 * Parses intentional `@Teammate` mentions from a settled BOT reply for BOT-to-BOT relay:
 * - Strips code blocks, inline code, blockquotes, and link URLs to prevent accidental wakeups.
 * - Ignores `@all` / `@everyone` / `@所有人` / `@全体` (reserved strictly for human senders).
 * - Filters out `selfBotId` and silently skips ambiguous colliding display names.
 * - Preserves appearance order and deduplicates target BOT IDs.
 */
export function parseBotReplyMentions(
  rawText: string,
  members: readonly MentionableMember[],
  selfBotId: string,
): string[] {
  const cleaned = stripMarkdownForMentionScan(rawText);
  const memberIds = new Set(members.map((m) => m.id));
  const matchesWithIndex: Array<{ index: number; botId: string }> = [];

  // 1. Collect structured `@[Name](bot:<id>)` wire tokens first while blanking all wire tokens.
  let stripped = '';
  let lastIdx = 0;
  for (const token of parseMentionTokens(cleaned)) {
    stripped += cleaned.slice(lastIdx, token.start) + ' '.repeat(token.raw.length);
    lastIdx = token.end;
    if (token.kind === 'bot' && token.id !== selfBotId && memberIds.has(token.id)) {
      matchesWithIndex.push({ index: token.start, botId: token.id });
    }
  }
  stripped += cleaned.slice(lastIdx);
  stripped = stripped.replace(WIRE_MENTION_TOKEN_RE, (m) => ' '.repeat(m.length));

  // 2. Build longest-name-first lookup map; colliding display names are silently skipped.
  const byFoldedName = new Map<string, MentionableMember[]>();
  for (const member of members) {
    const trimmed = member.name.trim();
    if (!trimmed) continue;
    const folded = trimmed.toLocaleLowerCase();
    const bucket = byFoldedName.get(folded) ?? [];
    bucket.push(member);
    byFoldedName.set(folded, bucket);
  }
  const uniqueNames = [...byFoldedName.entries()].sort((a, b) => b[0].length - a[0].length);

  // 3. Scan remaining `@` tokens (skipping emails, paths, escaped `\@`, scoped npm packages, and `@all` broadcasts).
  const lowerStripped = stripped.toLocaleLowerCase();
  for (let idx = 0; idx < stripped.length; idx += 1) {
    if (stripped[idx] !== '@') continue;
    const prevChar = stripped[idx - 1];
    if (isWordBeforeAt(prevChar) || prevChar === '/' || prevChar === '\\') continue;

    const after = lowerStripped.slice(idx + 1);
    for (const [foldedName, group] of uniqueNames) {
      if (!after.startsWith(foldedName)) continue;
      const nextChar = stripped[idx + 1 + foldedName.length];
      const asciiEnd = /[A-Za-z0-9]$/.test(foldedName);
      if (isContinuationAfterName(nextChar, asciiEnd)) continue;
      // Skip scoped npm/package identifiers like `@Frontend/core` or `@Scope/pkg`.
      if (asciiEnd && nextChar === '/' && /[A-Za-z0-9._-]/.test(stripped[idx + 2 + foldedName.length] ?? '')) {
        continue;
      }

      if (group.length === 1 && group[0]!.id !== selfBotId) {
        matchesWithIndex.push({ index: idx, botId: group[0]!.id });
      }
      idx += foldedName.length;
      break;
    }
  }

  matchesWithIndex.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const item of matchesWithIndex) {
    if (seen.has(item.botId)) continue;
    seen.add(item.botId);
    targets.push(item.botId);
  }
  return targets;
}

/**
 * Neutralizes closing XML-like fence tags inside untrusted message text to prevent
 * prompt-injection breakouts from `<group_transcript>` data blocks.
 */
export function neutralizeGroupFence(text: string): string {
  return text.replace(/<\/(group_transcript|group_instructions)>/gi, '</\u200B$1>');
}

/** Formats a single group message into a compact anti-spoofing JSONL transcript row. */
export function formatGroupTranscriptJsonlRow(msg: {
  seq: number;
  sender: { kind: 'user' | 'bot' | 'system'; displayName: string; botId?: string; principalId?: string };
  text: string;
  cardAction?: MessageCardActionMeta;
  replyToMessageId?: string;
  createdAt: number;
}): string {
  const rendered = renderMentionDisplayText(msg.text);
  const promptText = msg.cardAction ? formatCardActionPromptContent(rendered, msg.cardAction) : rendered;
  const isGuestUser =
    msg.sender.kind === 'user' &&
    typeof msg.sender.principalId === 'string' &&
    msg.sender.principalId.trim().length > 0 &&
    msg.sender.principalId.trim() !== 'owner';
  return JSON.stringify({
    seq: msg.seq,
    senderKind: msg.sender.kind,
    senderName: msg.sender.displayName,
    ...(isGuestUser ? { trust: 'guest' } : {}),
    ...(msg.sender.botId ? { botId: msg.sender.botId } : {}),
    ...(msg.replyToMessageId ? { replyTo: msg.replyToMessageId } : {}),
    text: neutralizeGroupFence(promptText),
  });
}
