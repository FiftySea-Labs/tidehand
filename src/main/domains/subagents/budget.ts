import { renderMentionDisplayText } from '@tidehand/composer-kit';
import type { Item, Store } from '../../../shared/host';
import { queryAllSessionMessages } from '../../storage/indexed-queries';

export const MAX_PARENT_SUMMARY_CHARS = 12_000;
const MAX_PARENT_SUMMARY_MESSAGES = 16;
const MAX_SINGLE_MESSAGE_EXCERPT_CHARS = 1_600;

export interface BudgetedSectionInput {
  readonly id: string;
  readonly text: string;
  readonly individualCap: number;
}

export interface BudgetedSectionOutput {
  readonly id: string;
  readonly text: string;
  readonly truncated: boolean;
}

function clipPreservingHeadAndTail(raw: string, limit: number): { text: string; truncated: boolean } {
  if (raw.length <= limit) return { text: raw, truncated: false };
  const marker = '\n\n...[truncated for subagent output budget]...\n\n';
  if (limit <= marker.length + 40) {
    return { text: `${raw.slice(0, Math.max(0, limit - 1))}…`, truncated: true };
  }
  const usable = limit - marker.length;
  const headLen = Math.floor(usable * 0.8);
  const tailLen = Math.max(0, usable - headLen);
  return {
    text: `${raw.slice(0, headLen)}${marker}${raw.slice(raw.length - tailLen)}`,
    truncated: true,
  };
}

/**
 * Distributes a shared batch character budget across multiple subagent outputs:
 * shorter outputs lock at their actual length so unused surplus is redistributed
 * fairly to longer outputs while respecting each item's individual cap.
 */
export function fitSectionsToBudget(
  sections: readonly BudgetedSectionInput[],
  totalBudget: number,
): BudgetedSectionOutput[] {
  if (sections.length === 0) return [];
  const effectiveCaps = sections.map((item) => Math.max(200, Math.min(item.individualCap, totalBudget)));
  const allocated = new Array<number>(sections.length).fill(0);
  const locked = new Array<boolean>(sections.length).fill(false);

  let remainingBudget = Math.max(0, totalBudget);
  let remainingCount = sections.length;

  while (remainingCount > 0 && remainingBudget > 0) {
    const share = Math.max(1, Math.floor(remainingBudget / remainingCount));
    let newlyLocked = false;
    for (let i = 0; i < sections.length; i += 1) {
      if (locked[i]) continue;
      const desired = Math.min(sections[i]!.text.length, effectiveCaps[i]!);
      if (desired <= share) {
        allocated[i] = desired;
        locked[i] = true;
        remainingBudget -= desired;
        remainingCount -= 1;
        newlyLocked = true;
      }
    }
    if (!newlyLocked) {
      const baseShare = Math.floor(remainingBudget / remainingCount);
      let remainder = remainingBudget - baseShare * remainingCount;
      for (let i = 0; i < sections.length; i += 1) {
        if (locked[i]) continue;
        const extra = remainder > 0 ? 1 : 0;
        if (remainder > 0) remainder -= 1;
        allocated[i] = Math.min(effectiveCaps[i]!, baseShare + extra);
        locked[i] = true;
      }
      remainingCount = 0;
    }
  }

  return sections.map((item, idx) => {
    const limit = Math.max(200, allocated[idx] ?? 200);
    const clipped = clipPreservingHeadAndTail(item.text, limit);
    return { id: item.id, text: clipped.text, truncated: clipped.truncated };
  });
}

type StoredTranscriptRow = Item & {
  botId?: string;
  sessionId?: string;
  role?: string;
  kind?: string;
  text?: string;
  seq?: number;
  createdAt?: number;
};

/**
 * Builds a bounded, text-only excerpt of recent parent session turns for
 * `contextMode: 'parent_summary'`. Strips attachments, images, and internal
 * reasoning blocks to keep subagent prompts compact and safe.
 */
export function buildSanitizedParentSummary(
  store: Store,
  botId: string,
  sessionId: string | undefined,
  maxChars = MAX_PARENT_SUMMARY_CHARS,
): string | undefined {
  if (!sessionId) return undefined;
  const rows = queryAllSessionMessages<StoredTranscriptRow & { botId: string; sessionId: string; seq: number }>(
    store,
    botId,
    sessionId,
  )
    .filter(
      (msg) =>
        (msg.role === 'user' || msg.role === 'assistant') &&
        msg.kind !== 'delegation_result' &&
        typeof msg.text === 'string' &&
        msg.text.trim().length > 0,
    )
    .sort((a, b) => (a.seq ?? a.createdAt ?? 0) - (b.seq ?? b.createdAt ?? 0))
    .slice(-MAX_PARENT_SUMMARY_MESSAGES);

  if (rows.length === 0) return undefined;

  const lines: string[] = [];
  let total = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const roleLabel = row.role === 'user' ? 'User' : 'Assistant';
    const rendered = renderMentionDisplayText(row.text!.trim()).replace(/\r\n/g, '\n');
    const clipped =
      rendered.length > MAX_SINGLE_MESSAGE_EXCERPT_CHARS
        ? `${rendered.slice(0, MAX_SINGLE_MESSAGE_EXCERPT_CHARS - 1)}…`
        : rendered;
    const entry = `[${roleLabel}]\n${clipped}`;
    if (total + entry.length + 2 > maxChars && lines.length > 0) break;
    lines.unshift(entry);
    total += entry.length + 2;
  }

  return lines.length > 0 ? lines.join('\n\n') : undefined;
}
