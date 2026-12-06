/**
 * Structured, bounded `<turn-context>` delta builder used across BOT and Group Chat
 * turns to stream mid-session changes in user messages without busting KV prompt caches.
 */

export type TurnContextKind =
  | 'memory_delta'
  | 'roster_delta'
  | 'capability_delta'
  | 'workspace_instructions_delta'
  | 'delegations'
  | 'schedule_digests'
  | 'mobile_context'
  | 'group_note';

export interface TurnContextSection {
  readonly kind: TurnContextKind;
  readonly lines: readonly string[];
}

const DEFAULT_MAX_TURN_CONTEXT_CHARS = 4_000;

function escapeTurnContextLine(line: string): string {
  return line.replace(/<\/turn-context>/gi, '<\\/turn-context>');
}

export function renderTurnContextBlock(
  sections: readonly TurnContextSection[],
  maxChars = DEFAULT_MAX_TURN_CONTEXT_CHARS,
): string | undefined {
  const lines: string[] = [];
  for (const section of sections) {
    for (const line of section.lines) {
      if (line.trim().length > 0) lines.push(escapeTurnContextLine(line));
    }
  }
  if (lines.length === 0) return undefined;
  return `<turn-context>\n${lines.join('\n').slice(0, maxChars)}\n</turn-context>`;
}

export function prependTurnContext(userText: string, turnContextBlock: string | undefined): string {
  if (!turnContextBlock) return userText;
  return `${turnContextBlock}\n\n${userText}`;
}
