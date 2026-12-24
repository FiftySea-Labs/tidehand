import { invoke, refreshHostScopes } from '../../../app/host';

/**
 * Persists dismissal of a failed BOT turn error card into the host Unified Inbox
 * triage ledger and refreshes scoped host views so the sidebar waiting badge and inbox
 * stay synchronized across BOT switches and restarts.
 */
export function persistFailedTurnDismiss(sessionId: string | undefined, runId: string): void {
  const itemIds = [...(sessionId ? [`failed_bot_turn:${sessionId}`] : []), `switch_offer:${runId}`];
  if (itemIds.length === 0) return;
  void invoke('inbox.dismiss', { itemIds })
    .then(() => {
      refreshHostScopes(['inbox_triage', 'runs', 'attention_requests']);
    })
    .catch(() => {});
}
