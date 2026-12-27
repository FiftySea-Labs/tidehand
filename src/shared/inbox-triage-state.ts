import { makeInboxItemId } from '@tidehand/remote-protocol';
import type { Item, Run, Store } from './host';
import { STORE_TABLES } from './store-tables';

type PersistedInboxTriage = Item & {
  disposition?: string;
  fingerprint?: string;
  expiresAt?: number;
};

export function triageDocId(principalId: string, itemId: string): string {
  return `${principalId}:${itemId}`;
}

/**
 * Checks whether a terminal failed/interrupted/partial BOT run has an active
 * persistent dismissal record in the Unified Inbox triage ledger for the given
 * principal. Matching on `fingerprint` guarantees that a newer failed retry
 * (with a new `run.id`) automatically resurfaces.
 */
export function isFailedRunDismissed(store: Store, principalId: string, run: Run, nowMs: number = Date.now()): boolean {
  if (run.status !== 'failed' && run.status !== 'interrupted' && run.status !== 'partial') {
    return false;
  }
  if (run.request.executor.kind !== 'bot') {
    return false;
  }
  if (run.request.trigger === 'group_message') {
    const expectedFp = `grouprun:${run.id}:${run.status}`;
    // 1. Per-run dismissal ledger (persists dismissals of historical non-latest rounds without overwriting siblings).
    const perRunItemId = makeInboxItemId('failed_bot_turn', `grouprun:${run.id}`);
    const perRunRec = store.get<PersistedInboxTriage>(
      STORE_TABLES.inbox_triage,
      triageDocId(principalId, perRunItemId),
    );
    if (
      perRunRec &&
      perRunRec.disposition === 'dismissed' &&
      typeof perRunRec.expiresAt === 'number' &&
      perRunRec.expiresAt > nowMs &&
      perRunRec.fingerprint === expectedFp
    ) {
      return true;
    }
    // 2. Per-(groupSessionId, botId) Unified Inbox dismissal ledger.
    const groupSessionId =
      typeof run.request.target.groupSessionId === 'string' && run.request.target.groupSessionId.trim()
        ? run.request.target.groupSessionId.trim()
        : typeof run.request.target.sessionId === 'string'
          ? run.request.target.sessionId.trim()
          : '';
    const botId = run.request.executor.id;
    if (groupSessionId) {
      const itemRef = botId ? `group:${groupSessionId}:${botId}` : `group:${groupSessionId}`;
      const failedItemId = makeInboxItemId('failed_bot_turn', itemRef);
      const failedRec = store.get<PersistedInboxTriage>(
        STORE_TABLES.inbox_triage,
        triageDocId(principalId, failedItemId),
      );
      if (
        failedRec &&
        failedRec.disposition === 'dismissed' &&
        typeof failedRec.expiresAt === 'number' &&
        failedRec.expiresAt > nowMs &&
        failedRec.fingerprint === expectedFp
      ) {
        return true;
      }
    }
  } else {
    const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : '';
    if (sessionId) {
      const failedItemId = makeInboxItemId('failed_bot_turn', sessionId);
      const failedRec = store.get<PersistedInboxTriage>(
        STORE_TABLES.inbox_triage,
        triageDocId(principalId, failedItemId),
      );
      if (
        failedRec &&
        failedRec.disposition === 'dismissed' &&
        typeof failedRec.expiresAt === 'number' &&
        failedRec.expiresAt > nowMs &&
        failedRec.fingerprint === `run:${run.id}:${run.status}`
      ) {
        return true;
      }
    }
  }
  const switchItemId = makeInboxItemId('switch_offer', run.id);
  const switchRec = store.get<PersistedInboxTriage>(STORE_TABLES.inbox_triage, triageDocId(principalId, switchItemId));
  if (
    switchRec &&
    switchRec.disposition === 'dismissed' &&
    typeof switchRec.expiresAt === 'number' &&
    switchRec.expiresAt > nowMs &&
    switchRec.fingerprint === `switch:${run.id}`
  ) {
    return true;
  }
  return false;
}
