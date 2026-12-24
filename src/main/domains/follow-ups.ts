import { HostError, type Data, type Handlers, type Item, type Run, type Runs, type Store } from '../../shared/host';
import type { Bots } from './bots';
import { bool, digest, id, integer, optionalText, text, version } from './common';
import { STORE_TABLES } from '../../shared/store-tables';

type Preferences = Item & { version: number; enabled: boolean };
type Condition = 'time' | 'blocked' | 'missing_input';
type State = 'pending' | 'queued' | 'awaiting' | 'responded' | 'ignored' | 'closed' | 'failed';
type FollowUp = Item & {
  version: number;
  botId: string;
  sessionId: string;
  title: string;
  reason?: string;
  condition: Condition;
  dueAt?: number;
  sourceMessageId?: string;
  sourceRunId?: string;
  status: State;
  runId?: string;
  responseRequestId?: string;
  responseText?: string;
  responseRunId?: string;
  updatedAt: number;
};

export function createFollowUps(store: Store, runs: Runs, bots: Bots) {
  const table = 'follow_ups';
  const recurring = new Set<State>(['pending', 'queued', 'awaiting']);
  const preferences = (botId: string) =>
    store.get<Preferences>(STORE_TABLES.follow_up_settings, botId) ?? { id: botId, version: 0, enabled: false };
  function get(botId: string, followUpId: string) {
    const item = store.get<FollowUp>(table, followUpId);
    if (!item || item.botId !== botId) throw new HostError('FOLLOW_UP_NOT_FOUND');
    return item;
  }
  function forInput(input: Data) {
    return get(text(input.botId, 'botId', 200), text(input.id, 'followUpId', 200));
  }
  function save(input: Data) {
    return store.transaction(() => {
      const botId = text(input.botId, 'botId', 200);
      bots.active(botId);
      const existingId = optionalText(input.id, 'followUpId', 200);
      const previous = existingId ? get(botId, existingId) : undefined;
      if (previous) {
        version(previous, input.expectedVersion);
        if (previous.status !== 'pending' && previous.status !== 'failed') throw new HostError('FOLLOW_UP_ACTIVE');
      }
      const sessionId = text(input.sessionId, 'sessionId', 200);
      bots.getSession(botId, sessionId, true);
      const title = text(input.title, 'title', 200);
      const reason = optionalText(input.reason, 'reason', 1000);
      const condition = input.condition ?? 'time';
      if (condition !== 'time' && condition !== 'blocked' && condition !== 'missing_input')
        throw new HostError('INVALID_FIELD', { field: 'condition' });
      const sourceMessageId = optionalText(input.sourceMessageId, 'sourceMessageId', 200);
      const sourceRunId = optionalText(input.sourceRunId, 'sourceRunId', 200);
      if (sourceRunId) {
        const run = runs.get(sourceRunId);
        if (
          run?.request.executor.kind !== 'bot' ||
          run.request.executor.id !== botId ||
          run.request.target.sessionId !== sessionId
        )
          throw new HostError('FOLLOW_UP_SOURCE_NOT_FOUND');
      }
      if (sourceMessageId && !bots.sessionMessages(botId, sessionId).some((row) => row.id === sourceMessageId)) {
        throw new HostError('FOLLOW_UP_SOURCE_NOT_FOUND');
      }
      if (condition !== 'time' && !sourceRunId) throw new HostError('FOLLOW_UP_SOURCE_NOT_FOUND');
      const dueAt = input.dueAt === undefined ? undefined : integer(input.dueAt, 'dueAt', 0, 8_640_000_000_000_000);
      if (condition === 'time' && dueAt === undefined) throw new HostError('INVALID_FIELD', { field: 'dueAt' });
      const duplicate = store
        .list<FollowUp>(table)
        .find(
          (item) =>
            item.botId === botId &&
            item.sessionId === sessionId &&
            item.title.toLocaleLowerCase() === title.toLocaleLowerCase() &&
            recurring.has(item.status) &&
            item.id !== existingId,
        );
      if (duplicate) throw new HostError('FOLLOW_UP_ACTIVE', { id: duplicate.id });
      return store.put<FollowUp>(table, {
        id: existingId ?? id(),
        version: (previous?.version ?? 0) + 1,
        botId,
        sessionId,
        title,
        reason,
        condition,
        dueAt,
        sourceMessageId,
        sourceRunId,
        status: 'pending',
        updatedAt: Date.now(),
      });
    });
  }
  function change(input: Data, status: State) {
    return store.transaction(() => {
      const row = forInput(input);
      version(row, input.expectedVersion);
      if (!recurring.has(row.status) && row.status !== 'failed') throw new HostError('FOLLOW_UP_RESOLVED');
      if (row.runId && row.status === 'queued') runs.cancel(row.runId);
      return store.put<FollowUp>(table, { ...row, status, updatedAt: Date.now(), version: row.version + 1 });
    });
  }
  const handlers: Handlers = {
    'followUps.settings': (input) => {
      const botId = text(input.botId, 'botId', 200);
      bots.get(botId);
      return preferences(botId);
    },
    'followUps.setEnabled': (input) =>
      store.transaction(() => {
        const botId = text(input.botId, 'botId', 200);
        bots.active(botId);
        const before = preferences(botId);
        if (before.version || input.expectedVersion !== undefined) version(before, input.expectedVersion);
        const enabled = bool(input.enabled, 'enabled');
        const result = store.put<Preferences>(STORE_TABLES.follow_up_settings, {
          ...before,
          version: before.version + 1,
          enabled,
        });
        if (!enabled) {
          for (const item of store.list<FollowUp>(table)) {
            if (item.botId === botId && item.status === 'queued' && item.runId) runs.cancel(item.runId);
          }
        }
        return result;
      }),
    'followUps.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      bots.get(botId);
      return store
        .list<FollowUp>(table)
        .filter((row) => row.botId === botId)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },
    'followUps.save': (input) => save(input),
    'followUps.ignore': (input) => change(input, 'ignored'),
    'followUps.close': (input) => change(input, 'closed'),
    'followUps.respond': (input) =>
      store.transaction(() => {
        const row = forInput(input);
        const requestId = text(input.requestId, 'requestId', 160);
        const responseText = text(input.text, 'text');
        if (row.responseRequestId === requestId) {
          if (row.responseText !== digest(responseText)) throw new HostError('REQUEST_CONFLICT');
          return { runId: row.responseRunId };
        }
        version(row, input.expectedVersion);
        if (row.status !== 'awaiting') throw new HostError('FOLLOW_UP_NOT_AWAITING');
        const source = row.sourceRunId ? runs.get(row.sourceRunId) : undefined;
        if (row.condition === 'missing_input' && source?.status === 'waiting_input') {
          return { runId: source.id, attentionRequired: true };
        }
        const explicitOrigin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const result = bots.submit({
          botId: row.botId,
          sessionId: row.sessionId,
          text: responseText,
          requestId: 'follow-up-answer:' + digest([row.id, requestId]),
          ...(explicitOrigin ? { origin: explicitOrigin } : {}),
        });
        store.put<FollowUp>(table, {
          ...row,
          status: 'responded',
          version: row.version + 1,
          responseRequestId: requestId,
          responseText: digest(responseText),
          responseRunId: result.runId,
          updatedAt: Date.now(),
        });
        return { runId: result.runId };
      }),
  };

  function tick(now: number) {
    for (const row of store.list<FollowUp>(table)) {
      if (!preferences(row.botId).enabled || bots.get(row.botId).archived) continue;
      const source = row.sourceRunId ? runs.get(row.sourceRunId) : undefined;
      if (
        row.condition === 'missing_input' &&
        row.status === 'awaiting' &&
        source?.status !== 'waiting_input' &&
        source?.status !== 'waiting_approval'
      ) {
        store.put<FollowUp>(table, { ...row, status: 'responded', version: row.version + 1, updatedAt: now });
        continue;
      }
      if (row.status !== 'pending') continue;
      const ready =
        row.condition === 'time'
          ? (row.dueAt ?? Infinity) <= now
          : row.condition === 'missing_input'
            ? source?.status === 'waiting_input'
            : source?.status === 'failed' || source?.status === 'interrupted';
      if (!ready) continue;
      store.transaction(() => {
        const latest = get(row.botId, row.id);
        try {
          bots.getSession(row.botId, row.sessionId, true);
        } catch (error) {
          if (!(error instanceof HostError)) throw error;
          store.put<FollowUp>(table, {
            ...latest,
            status: 'failed',
            error: error.code,
            version: latest.version + 1,
            updatedAt: now,
          });
          return;
        }
        if (row.condition === 'missing_input' && source?.status === 'waiting_input') {
          store.put<FollowUp>(table, {
            ...latest,
            status: 'awaiting',
            runId: source.id,
            version: latest.version + 1,
            updatedAt: now,
          });
          return;
        }
        const run = runs.start({
          requestId: 'follow-up:' + row.id + ':' + row.version,
          trigger: 'follow_up',
          executor: { kind: 'bot', id: row.botId },
          target: { sessionId: row.sessionId },
          input: {
            instruction: 'Follow up on: ' + row.title + (row.reason ? '\nReason: ' + row.reason : ''),
            historyScope: 0,
          },
          origin: {
            followUpId: row.id,
            sourceLabel: row.title,
            sourceRunId: row.sourceRunId,
            sourceMessageId: row.sourceMessageId,
          },
        });
        store.put<FollowUp>(table, {
          ...latest,
          status: 'queued',
          runId: run.id,
          version: latest.version + 1,
          updatedAt: now,
        });
      });
    }
  }
  function check(run: Run) {
    const row = get(run.request.executor.id, text(run.request.origin?.followUpId, 'followUpId', 200));
    if (row.runId !== run.id || row.status !== 'queued' || !preferences(row.botId).enabled) {
      throw new HostError('FOLLOW_UP_DISABLED');
    }
  }
  function settle(run: Run) {
    const followUpId = run.request.origin?.followUpId;
    const row = typeof followUpId === 'string' ? store.get<FollowUp>(table, followUpId) : undefined;
    if (!row || row.runId !== run.id || row.status !== 'queued') return false;
    const bot = store.get(STORE_TABLES.bots, row.botId);
    const session = store.get(STORE_TABLES.bot_sessions, row.sessionId);
    const source = row.sourceMessageId ? store.get(STORE_TABLES.messages, row.sourceMessageId) : undefined;
    const sourceStillUsable =
      !row.sourceMessageId || (source?.botId === row.botId && source?.sessionId === row.sessionId);
    const canPublish =
      run.status === 'succeeded' &&
      Boolean(run.text.trim()) &&
      preferences(row.botId).enabled &&
      Boolean(bot && !bot.archived && session?.botId === row.botId && !session.archived && sourceStillUsable);
    store.put<FollowUp>(table, {
      ...row,
      status: canPublish ? 'awaiting' : 'failed',
      error: canPublish ? undefined : (run.error ?? 'FOLLOW_UP_UNAVAILABLE'),
      version: row.version + 1,
      updatedAt: Date.now(),
    });
    return canPublish;
  }
  function invalidate(botId: string, sourceIds: string[]) {
    const sources = new Set(sourceIds);
    for (const row of store.list<FollowUp>(table)) {
      if (
        row.botId === botId &&
        (sources.has(row.sessionId) || (row.sourceMessageId && sources.has(row.sourceMessageId)))
      ) {
        store.remove(table, row.id);
      }
    }
  }
  return { handlers, tick, settle, check, invalidate };
}
