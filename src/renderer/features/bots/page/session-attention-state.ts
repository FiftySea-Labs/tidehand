import { deriveTurnNavEntries } from '@tidehand/composer-kit';
import { attentionMatchesScopedRuns, type AttentionLineageScope } from '@tidehand/remote-protocol';
import type { ControlActionRecord, Run } from '../../../../shared/host';
import { isPending } from '../../operations/DesktopAttention';
import type { AttentionItem } from '../../operations/live-types';
import type { ConversationMessage } from '../live-types';

/**
 * Groups control-action receipts by run ID for inline transcript attribution.
 */
export function groupControlActionsByRunId(
  items: readonly ControlActionRecord[] | undefined,
): Map<string, ControlActionRecord[]> {
  const grouped = new Map<string, ControlActionRecord[]>();
  for (const item of items ?? []) {
    const list = grouped.get(item.runId) ?? [];
    list.push(item);
    grouped.set(item.runId, list);
  }
  return grouped;
}

/**
 * Projects conversation messages into navigation rail turn entries shared by
 * primary and split-pane BOT transcripts.
 */
export function deriveBotTranscriptNavTurns(messages: readonly ConversationMessage[]) {
  return deriveTurnNavEntries(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      kind: message.kind,
      createdAt: message.createdAt,
      steered: message.steered,
      attachmentNames: message.attachments?.map((att) => att.name),
      attachmentCount: message.attachments?.length ?? 0,
    })),
  );
}

/**
 * Returns true when any pending attention belongs directly to `runs` or bubbles
 * up from a descendant Flow/BOT run within `lineageScope`.
 */
export function hasScopedPendingAttention(
  attentions: readonly AttentionItem[] | undefined,
  runs: readonly Run[],
  lineageScope: AttentionLineageScope,
): boolean {
  if (!attentions || attentions.length === 0) return false;
  const ids = new Set(runs.map((run) => run.id));
  return attentions.some((item) => isPending(item) && attentionMatchesScopedRuns(item, ids, lineageScope));
}

/**
 * Projects an active parent run's display status to `waiting_approval` or
 * `waiting_input` whenever a descendant child/grandchild run has a pending
 * attention item, preventing a false "Running / Thinking" appearance.
 */
export function resolveSessionDisplayActiveRun(
  activeRun: Run | undefined,
  sessionRuns: readonly Run[],
  attentions: readonly AttentionItem[] | undefined,
  lineageScope: AttentionLineageScope,
): Run | undefined {
  if (!activeRun) return undefined;
  if (activeRun.status === 'waiting_approval' || activeRun.status === 'waiting_input') return activeRun;
  if (!attentions || attentions.length === 0) return activeRun;
  const ids = new Set(sessionRuns.map((run) => run.id));
  const pending = attentions.filter((item) => isPending(item) && attentionMatchesScopedRuns(item, ids, lineageScope));
  if (pending.length === 0) return activeRun;
  return {
    ...activeRun,
    status: pending.some((item) => item.kind === 'approval') ? 'waiting_approval' : 'waiting_input',
  };
}
