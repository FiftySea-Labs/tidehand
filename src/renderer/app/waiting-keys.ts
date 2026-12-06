import type { UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';
import type { AttentionItem } from '../features/operations/live-types';

export function computeWaitingEntityKeys(input: {
  desktop: boolean;
  inbox: UnifiedInboxSnapshot | undefined;
  attentions: readonly AttentionItem[];
  runs: readonly Run[];
  isPendingAttention: (item: AttentionItem) => boolean;
}): ReadonlySet<string> {
  const keys = new Set<string>();
  if (!input.desktop) return keys;
  if (input.inbox) {
    for (const item of input.inbox.items) {
      if (!item.blocking && item.group !== 'fix') continue;
      if (item.entity.kind === 'bot' || item.entity.kind === 'flow' || item.entity.kind === 'group') {
        keys.add(`${item.entity.kind}:${item.entity.id}`);
      }
    }
    return keys;
  }
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  for (const item of input.attentions) {
    if (!input.isPendingAttention(item)) continue;
    const run = item.runId ? runsById.get(item.runId) : undefined;
    if (run?.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string') {
      keys.add(`group:${run.request.target.groupChatId}`);
      continue;
    }
    if (run?.request.executor.kind === 'bot') {
      keys.add(`bot:${run.request.executor.id}`);
      continue;
    }
    if (run?.request.executor.kind === 'flow') {
      keys.add(`flow:${run.request.executor.id}`);
      continue;
    }
    const details = item.details as Record<string, unknown> | undefined;
    if (typeof details?.groupChatId === 'string' && details.groupChatId) {
      keys.add(`group:${details.groupChatId}`);
    } else if (typeof details?.botId === 'string' && details.botId) {
      keys.add(`bot:${details.botId}`);
    } else if (typeof details?.flowId === 'string' && details.flowId) {
      keys.add(`flow:${details.flowId}`);
    }
  }
  return keys;
}
