/**
 * Pure structured @mention parser and anti-injection transcript formatter
 * for TideHand Multi-BOT Group Chats (P0-B).
 *
 * Wire token format: `@[DisplayName](bot:<botId>)`
 * Fallback: longest-name-first plain `@Name` matching with Unicode boundary checks,
 * rejecting ambiguous hand-typed names rather than broadcasting silently.
 */

export interface MentionableMember {
  id: string;
  name: string;
}

export interface ParsedGroupMentions {
  mentionedBotIds: string[];
  mentionedAll: boolean;
  ambiguousNames: string[];
}

const WIRE_MENTION_RE = /@\[([^\]]{1,120})\]\(bot:([A-Za-z0-9._:-]{1,128})\)/g;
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
  const safeName = member.name.replace(/[\[\]()]/g, '').trim() || member.id;
  return `@[${safeName}](bot:${member.id})`;
}

/** Converts wire mention tokens into clean human-readable `@DisplayName` text for UI display or prompts. */
export function renderMentionDisplayText(raw: string): string {
  return raw.replace(WIRE_MENTION_RE, (_, displayName: string) => `@${displayName}`);
}

/**
 * Parses explicit `@BOT` and `@all` mentions from a group chat message.
 * - Preserves appearance order and deduplicates bot IDs.
 * - Supports structured wire tokens `@[Name](bot:<id>)` first.
 * - Falls back to plain-text `@Name` matching (longest member name first, case-insensitive).
 * - Reports colliding hand-typed names in `ambiguousNames` instead of guessing.
 */
export function parseGroupMentions(
  rawText: string,
  members: readonly MentionableMember[],
): ParsedGroupMentions {
  const memberIds = new Set(members.map((m) => m.id));
  const mentioned: string[] = [];
  const seen = new Set<string>();
  const ambiguousNames: string[] = [];
  const ambiguousSeen = new Set<string>();

  // 1. Strip & collect structured wire tokens first (recording positions to preserve order).
  const matchesWithIndex: Array<{ index: number; botId: string }> = [];
  let stripped = '';
  let lastIdx = 0;
  for (const match of rawText.matchAll(WIRE_MENTION_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const botId = match[2]!;
    stripped += rawText.slice(lastIdx, start) + ' '.repeat(match[0].length);
    lastIdx = end;
    if (memberIds.has(botId)) {
      matchesWithIndex.push({ index: start, botId });
    }
  }
  stripped += rawText.slice(lastIdx);

  // 2. Check @all / @everyone / @所有人 / @全体 in remaining text.
  const mentionedAll = ALL_MENTION_RE.test(stripped);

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
  replyToMessageId?: string;
  createdAt: number;
}): string {
  return JSON.stringify({
    seq: msg.seq,
    senderKind: msg.sender.kind,
    senderName: msg.sender.displayName,
    ...(msg.sender.botId ? { botId: msg.sender.botId } : {}),
    ...(msg.replyToMessageId ? { replyTo: msg.replyToMessageId } : {}),
    text: neutralizeGroupFence(renderMentionDisplayText(msg.text)),
  });
}
