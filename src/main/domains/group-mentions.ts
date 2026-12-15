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
 * Neutralizes closing XML-like fence tags inside untrusted message text to prevent
 * prompt-injection breakouts from `<group_transcript>` data blocks.
 */
export function neutralizeGroupFence(text: string): string {
  return text.replace(/<\/(group_transcript|group_instructions)>/gi, '</\u200B$1>');
}

/** Formats a single group message into a compact anti-spoofing JSONL transcript row. */
export function formatGroupTranscriptJsonlRow(msg: {
  seq: number;
  sender: { kind: 'user' | 'bot' | 'system'; displayName: string; botId?: string };
  text: string;
  cardAction?: MessageCardActionMeta;
  replyToMessageId?: string;
  createdAt: number;
}): string {
  const rendered = renderMentionDisplayText(msg.text);
  const promptText = msg.cardAction ? formatCardActionPromptContent(rendered, msg.cardAction) : rendered;
  return JSON.stringify({
    seq: msg.seq,
    senderKind: msg.sender.kind,
    senderName: msg.sender.displayName,
    ...(msg.sender.botId ? { botId: msg.sender.botId } : {}),
    ...(msg.replyToMessageId ? { replyTo: msg.replyToMessageId } : {}),
    text: neutralizeGroupFence(promptText),
  });
}
