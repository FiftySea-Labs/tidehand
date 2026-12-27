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

/**
 * Persists dismissal of a failed group-chat member turn into the host Unified Inbox
 * triage ledger so dismissing inside the group chat clears Inbox and vice versa.
 */
export function persistGroupFailedTurnDismiss(
  _groupSessionId: string | undefined,
  _botId: string | undefined,
  runId: string,
): void {
  // Always dismiss by per-run `grouprun:<runId>` so dismissing an older failed round
  // never accidentally dismisses a newer failed round of the same BOT.
  const itemIds = [`failed_bot_turn:grouprun:${runId}`, `switch_offer:${runId}`];
  void invoke('inbox.dismiss', { itemIds })
    .then(() => {
      refreshHostScopes(['inbox_triage', 'runs', 'attention_requests']);
    })
    .catch(() => {});
}
