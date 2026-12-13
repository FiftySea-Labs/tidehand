import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Models, type SteerDeliveryResult } from '../../shared/host';
import { createDomains } from '../domains/index';
import { createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from './runs';

function setupHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-steer-text-limit-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
    steer: options.steer,
    steerCapability: options.steerCapability,
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { store, runtime, domains, invoke, cleanup };
}

test('conversations.send, runs.steerActive fallback, and runs.updateQueued share the 100,000-char conversation text limit', async () => {
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const { runtime, invoke, cleanup } = setupHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'BLOCK_ACTIVE_TURN') {
        markFirstStarted();
        await firstGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: 'OK' };
    },
    async steer() {
      return 'unsupported';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'LimitBot', role: 'Helper.' });
    const longPrompt = 'x'.repeat(25_000);
    const maxPrompt = 'm'.repeat(100_000);
    const overLimitPrompt = 'z'.repeat(100_001);

    // 1. conversations.send accepts 25,000 chars and up to 100,000 chars, rejecting 100,001 chars.
    const sentLong = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-send-25k',
      text: longPrompt,
    });
    assert.ok(sentLong.runId);
    await runtime.runs.wait(sentLong.runId);

    const sentMax = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sentLong.sessionId,
      requestId: 'req-send-100k',
      text: maxPrompt,
    });
    assert.ok(sentMax.runId);
    await runtime.runs.wait(sentMax.runId);

    await assert.rejects(
      () =>
        invoke('conversations.send', {
          botId: bot.id,
          sessionId: sentLong.sessionId,
          requestId: 'req-send-over',
          text: overLimitPrompt,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // 2. Active turn + runs.steerActive fallback to conversations.send succeeds for 25,000 chars.
    const activeTurn = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: sentLong.sessionId,
      requestId: 'req-active-turn',
      text: 'BLOCK_ACTIVE_TURN',
    });
    await firstStarted;

    const fallbackSteer = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: activeTurn.sessionId,
      requestId: 'req-steer-25k',
      text: longPrompt,
    });
    assert.equal(fallbackSteer.delivery, 'queued');
    if (fallbackSteer.delivery === 'queued') {
      assert.equal(fallbackSteer.reason, 'STEER_UNSUPPORTED');
    }
    assert.ok(fallbackSteer.runId);
    assert.ok(fallbackSteer.messageId);

    // 3. Replay with same requestId returns idempotently without throwing or duplicating.
    const replayedSteer = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: activeTurn.sessionId,
      requestId: 'req-steer-25k',
      text: longPrompt,
    });
    assert.equal(replayedSteer.delivery, 'queued');
    assert.equal(replayedSteer.runId, fallbackSteer.runId);
    assert.equal(replayedSteer.messageId, fallbackSteer.messageId);

    // 4. runs.updateQueued accepts 25,000 chars and rejects 100,001 chars.
    const updatedQueued = await invoke<{ id: string; request: { input?: { text?: string } } }>('runs.updateQueued', {
      runId: fallbackSteer.runId,
      text: `${longPrompt} updated`,
    });
    assert.equal(updatedQueued.request.input?.text?.length, 25_008);

    await assert.rejects(
      () =>
        invoke('runs.updateQueued', {
          runId: fallbackSteer.runId,
          text: overLimitPrompt,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_INPUT',
    );

    await assert.rejects(
      () =>
        invoke('runs.steerActive', {
          botId: bot.id,
          sessionId: activeTurn.sessionId,
          requestId: 'req-steer-over',
          text: overLimitPrompt,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_INPUT',
    );

    releaseFirst();
    await runtime.runs.wait(activeTurn.runId);
    await runtime.runs.wait(fallbackSteer.runId);
  } finally {
    releaseFirst();
    await cleanup();
  }
});
