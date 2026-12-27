import { HostError, type Run } from '../../../shared/host';
import type { GroupBotCursor } from '../group-chat-history';
import type { GroupMessage } from '../group-chat-types';

const RETRYABLE_GROUP_RUN_STATUSES = new Set<Run['status']>(['failed', 'cancelled', 'interrupted']);

/**
 * Validates that a group chat member run is in a retryable failure state and that the
 * member BOT's delivery cursor has not already advanced past the failed round's trigger.
 */
export function assertGroupRetryEligible(
  failedRun: Run,
  triggerMessage: Pick<GroupMessage, 'seq'>,
  memberCursor: GroupBotCursor | undefined,
): void {
  const hasDeliveredContent = Boolean(
    failedRun.text?.trim() ||
      (failedRun.uiBlocks?.length ?? 0) > 0 ||
      (Array.isArray(failedRun.result?.attachments) && failedRun.result.attachments.length > 0),
  );
  const isEmptyPartial = failedRun.status === 'partial' && !hasDeliveredContent;
  if (!RETRYABLE_GROUP_RUN_STATUSES.has(failedRun.status) && !isEmptyPartial) {
    throw new HostError('RUN_NOT_RETRYABLE', {
      runId: failedRun.id,
      status: failedRun.status,
    });
  }
  const lastDeliveredSeq = memberCursor?.lastDeliveredSeq ?? 0;
  const alreadyInLedger = (memberCursor?.deliveredTurns ?? []).some((turn) =>
    turn.messageSeqs.includes(triggerMessage.seq),
  );
  if (lastDeliveredSeq >= triggerMessage.seq || alreadyInLedger) {
    throw new HostError('GROUP_RETRY_STALE_ROUND', {
      runId: failedRun.id,
      botId: failedRun.request.executor.id,
      triggerSeq: triggerMessage.seq,
      lastDeliveredSeq,
    });
  }
}
