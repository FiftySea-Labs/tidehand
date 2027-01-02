import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { createBotAutoCompactor } from './auto-compaction';
import { applySessionModelOverride } from './session-model-override';
import { createDomains } from '../index';
import type { Bot, Message, Session } from './types';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedCompactionEligibleWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-precompact-abort-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const secrets = {
    get: async () => undefined,
    set: async () => {},
    delete: async () => {},
    remove: async () => {},
  };
  const domains = createDomains(store, runtime.runs, secrets, () => {}, { root: dir });
  const invoke = async <T = Data>(action: string, input: Data = {}): Promise<T> => {
    const fn = domains.handlers[action] ?? runtime.handlers[action];
    assert.ok(fn, `Missing handler for ${action}`);
    return (await fn(input)) as T;
  };

  store.put(STORE_TABLES.settings, {
    id: 'desktop',
    version: 1,
    behavior: { backgroundPreCompaction: true },
  });
  store.put(STORE_TABLES.model_connections, { id: 'conn-a', kind: 'pi', enabled: true });
  store.put(STORE_TABLES.model_connections, { id: 'conn-b', kind: 'pi', enabled: true });
  store.put(STORE_TABLES.models, {
    id: 'model-a',
    connectionId: 'conn-a',
    modelId: 'alpha-1',
    contextWindow: 20_000,
  });
  store.put(STORE_TABLES.models, {
    id: 'model-b',
    connectionId: 'conn-b',
    modelId: 'beta-1',
    contextWindow: 20_000,
  });

  return {
    store,
    domains,
    invoke,
    cleanup() {
      domains.close?.();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function populateMessages(store: Store, botId: string, sessionId: string): Message[] {
  const out: Message[] = [];
  for (let seq = 1; seq <= 6; seq += 1) {
    out.push(
      store.put<Message>(STORE_TABLES.messages, {
        id: `${sessionId}-msg-${seq}`,
        botId,
        sessionId,
        seq,
        role: seq % 2 === 1 ? 'user' : 'assistant',
        text: `Detailed architecture message #${seq} for session ${sessionId}.`,
        createdAt: 1_000 + seq,
      }),
    );
  }
  return out;
}

test('aborts active background pre-compaction and clears stale prepared summary when session model override changes without disturbing sibling sessions', async () => {
  const { store, invoke, cleanup } = seedCompactionEligibleWorkspace();
  try {
    const bot = await invoke<Bot>('bots.save', {
      name: 'SwitchAbortBot',
      role: 'Engineer.',
      selection: { kind: 'direct', connectionId: 'conn-a', modelId: 'alpha-1' },
    });
    const sessionA = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Session A' });
    const sessionB = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Session B' });
    const msgsA = populateMessages(store, bot.id, sessionA.id);
    const msgsB = populateMessages(store, bot.id, sessionB.id);

    const deferredA = createDeferred<string>();
    const observedSignals = new Map<string, AbortSignal | undefined>();

    const autoCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
      sessionMessages: (_b, sid) => (sid === sessionA.id ? msgsA : msgsB),
      latestSessionReportedTokens: () => 15_000, // 75% >= 65% watermark
      writeMessage: (sess, role, body) =>
        store.put<Message>(STORE_TABLES.messages, {
          id: `sys-${sess.id}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: 99,
          role,
          text: body,
          createdAt: Date.now(),
        }),
      getCompactionSummarizer: () => async (params) => {
        const sig = (params as typeof params & { signal?: AbortSignal }).signal;
        if (params.sessionId) observedSignals.set(params.sessionId, sig);
        if (params.sessionId === sessionA.id) {
          return deferredA.promise;
        }
        return 'Prepared structured background summary for sibling Session B that must remain intact.';
      },
    });

    // Prepare sibling Session B to completion first.
    const preparedB = await autoCompactor.prepareBackgroundPreCompactionNow(bot.id, sessionB.id);
    assert.ok(preparedB);
    assert.equal(autoCompactor.hasPreparedPreCompaction(bot, sessionB), true);

    // Start in-flight background pre-compaction on Session A.
    const inFlightPromiseA = autoCompactor.prepareBackgroundPreCompactionNow(bot.id, sessionA.id);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(autoCompactor.isPreCompactionInFlight(sessionA.id), true);
    assert.equal(observedSignals.get(sessionA.id)?.aborted, false);

    // Switch Session A's modelOverride while pre-compaction is in-flight!
    const updatedA = applySessionModelOverride(
      {
        store,
        getActiveBot: (idVal) => store.get<Bot>(STORE_TABLES.bots, idVal)!,
        getSession: (_b, sid) => store.get<Session>(STORE_TABLES.bot_sessions, sid)!,
        invalidateSessionWarmPrefix: (sid) => autoCompactor.invalidateSessionWarmPrefix(sid),
      },
      {
        botId: bot.id,
        sessionId: sessionA.id,
        selection: { kind: 'direct', connectionId: 'conn-b', modelId: 'beta-1' },
      },
    );

    assert.equal(observedSignals.get(sessionA.id)?.aborted, true, 'Per-session AbortSignal must abort immediately');
    assert.equal(autoCompactor.isPreCompactionInFlight(sessionA.id), false);
    // In-flight promise settles immediately as undefined without waiting for deferredA!
    assert.equal(await inFlightPromiseA, undefined);

    // Even if the abandoned old-model request resolves later, no stale summary is cached.
    deferredA.resolve('Stale old-model alpha-1 summary that must be discarded after model switch.');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(autoCompactor.hasPreparedPreCompaction(bot, updatedA), false);

    // Sibling Session B's prepared summary stays untouched.
    assert.equal(autoCompactor.hasPreparedPreCompaction(bot, sessionB), true);

    // Switching Session B's modelOverride also immediately clears its cached prepared summary.
    const updatedB = applySessionModelOverride(
      {
        store,
        getActiveBot: (idVal) => store.get<Bot>(STORE_TABLES.bots, idVal)!,
        getSession: (_b, sid) => store.get<Session>(STORE_TABLES.bot_sessions, sid)!,
        invalidateSessionWarmPrefix: (sid) => autoCompactor.invalidateSessionWarmPrefix(sid),
      },
      {
        botId: bot.id,
        sessionId: sessionB.id,
        selection: { kind: 'direct', connectionId: 'conn-b', modelId: 'beta-1' },
      },
    );
    assert.equal(autoCompactor.hasPreparedPreCompaction(bot, updatedB), false);
    autoCompactor.dispose();
  } finally {
    cleanup();
  }
});

test('aborts in-flight pre-compaction and clears prepared summaries across all BOT sessions when BOT default model changes', async () => {
  const { store, invoke, cleanup } = seedCompactionEligibleWorkspace();
  try {
    // Configure an auxiliary model so even auxiliary-summarized pre-compactions verify BOT-level invalidation.
    store.put(STORE_TABLES.settings, {
      id: 'role-defaults',
      auxiliary: [{ kind: 'direct', connectionId: 'conn-a', modelId: 'alpha-1' }],
    });

    const bot = await invoke<Bot>('bots.save', {
      name: 'BotDefaultModelSwitch',
      role: 'Architect.',
      selection: { kind: 'direct', connectionId: 'conn-a', modelId: 'alpha-1' },
    });
    const sessionInFlight = await invoke<Session>('conversations.create', { botId: bot.id, title: 'In-flight' });
    const sessionCached = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Cached' });
    const msgsInFlight = populateMessages(store, bot.id, sessionInFlight.id);
    const msgsCached = populateMessages(store, bot.id, sessionCached.id);

    const deferred = createDeferred<string>();
    let capturedSignal: AbortSignal | undefined;

    const autoCompactor = createBotAutoCompactor({
      store,
      memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
      sessionMessages: (_b, sid) => (sid === sessionInFlight.id ? msgsInFlight : msgsCached),
      latestSessionReportedTokens: () => 15_500,
      writeMessage: (sess, role, body) =>
        store.put<Message>(STORE_TABLES.messages, {
          id: `sys-${sess.id}`,
          botId: sess.botId,
          sessionId: sess.id,
          seq: 99,
          role,
          text: body,
          createdAt: Date.now(),
        }),
      getCompactionSummarizer: () => async (params) => {
        if (params.sessionId === sessionInFlight.id) {
          capturedSignal = (params as typeof params & { signal?: AbortSignal }).signal;
          return deferred.promise;
        }
        return 'Cached pre-compaction summary produced under the previous BOT default model.';
      },
    });

    assert.ok(await autoCompactor.prepareBackgroundPreCompactionNow(bot.id, sessionCached.id));
    assert.equal(autoCompactor.hasPreparedPreCompaction(bot, sessionCached), true);

    const inFlight = autoCompactor.prepareBackgroundPreCompactionNow(bot.id, sessionInFlight.id);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(autoCompactor.isPreCompactionInFlight(sessionInFlight.id), true);
    assert.equal(capturedSignal?.aborted, false);

    // Update BOT default selection and trigger invalidateBotWarmPrefixes (matching bots.save behavior).
    const updatedBot = store.put<Bot>(STORE_TABLES.bots, {
      ...bot,
      version: bot.version + 1,
      selection: { kind: 'direct', connectionId: 'conn-b', modelId: 'beta-1' },
      updatedAt: Date.now(),
    });
    autoCompactor.invalidateBotWarmPrefixes(updatedBot.id);

    assert.equal(capturedSignal?.aborted, true, 'BOT model change must abort in-flight pre-compaction immediately');
    assert.equal(autoCompactor.isPreCompactionInFlight(sessionInFlight.id), false);
    assert.equal(await inFlight, undefined);

    // Resolve old deferred late and verify neither session retains a stale prepared summary.
    deferred.resolve('Late summary from previous BOT default model that must never be cached.');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(autoCompactor.hasPreparedPreCompaction(updatedBot, sessionInFlight), false);
    assert.equal(autoCompactor.hasPreparedPreCompaction(updatedBot, sessionCached), false);
    autoCompactor.dispose();
  } finally {
    cleanup();
  }
});
