import type { Store } from '../../../shared/host';
import { redactSecretTokens, type ScheduleDigestRecord } from './types';

export const SCHEDULE_DIGESTS_TABLE = 'schedule_digests';
export const SCHEDULE_DIGEST_MAX_ENTRY_CHARS = 1_500;
export const SCHEDULE_DIGEST_MAX_UNREAD_BYTES = 6_144;

export function createScheduleDigestStore(store: Store, now: () => number = () => Date.now()) {
  function appendScheduleDigest(params: {
    botId: string;
    scheduleId?: string;
    title: string;
    summary: string;
    runId: string;
  }): void {
    const cleanSummary = redactSecretTokens(params.summary.trim()).slice(0, SCHEDULE_DIGEST_MAX_ENTRY_CHARS);
    if (!cleanSummary) return;
    const digestId = `sdig:${params.runId}`;
    store.transaction(() => {
      if (store.get<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, digestId)) return;
      store.put<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, {
        id: digestId,
        botId: params.botId,
        ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
        title: params.title.slice(0, 120),
        summary: cleanSummary,
        runId: params.runId,
        createdAt: now(),
      });
      // Enforce a rolling 6 KB cap per BOT on unread standalone schedule digests without evicting the newly added row.
      const unread = store
        .list<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE)
        .filter((row) => row.botId === params.botId && !row.consumedAt)
        .sort((a, b) => a.createdAt - b.createdAt);
      let totalBytes = unread.reduce((sum, row) => sum + Buffer.byteLength(row.summary, 'utf8'), 0);
      for (const oldest of unread) {
        if (totalBytes <= SCHEDULE_DIGEST_MAX_UNREAD_BYTES) break;
        if (oldest.id === digestId) continue;
        store.remove(SCHEDULE_DIGESTS_TABLE, oldest.id);
        totalBytes -= Buffer.byteLength(oldest.summary, 'utf8');
      }
    });
  }

  function listUnreadScheduleDigests(botId: string): ScheduleDigestRecord[] {
    return store
      .list<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE)
      .filter((row) => row.botId === botId && !row.consumedAt)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-8);
  }

  function markScheduleDigestsConsumed(ids: readonly string[]): void {
    const consumedAt = now();
    store.transaction(() => {
      for (const digestId of ids) {
        const row = store.get<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, digestId);
        if (row && !row.consumedAt) {
          store.put<ScheduleDigestRecord>(SCHEDULE_DIGESTS_TABLE, { ...row, consumedAt });
        }
      }
    });
  }

  return {
    appendScheduleDigest,
    listUnreadScheduleDigests,
    markScheduleDigestsConsumed,
  };
}
