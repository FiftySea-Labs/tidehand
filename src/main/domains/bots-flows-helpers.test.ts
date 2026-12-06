import assert from 'node:assert/strict';
import test from 'node:test';
import { createBotAutoCompactor } from './bots/auto-compaction';
import {
  formatRuntimeEnvironmentContext,
  normalizeAutoCompactThreshold,
  normalizePermissionPolicy,
  normalizeStarterPrompts,
  parseHistoryAfterBound,
  sanitizeContextRefsInput,
} from './bots/types';
import { formatDurationMs, redactFlowInput } from './flows/schema';
import { markFlowEarlyExit, recordFlowStep, validateFlowDefinition } from './flows';

test('bots/types normalizers enforce validation rules and format runtime context', () => {
  assert.equal(normalizePermissionPolicy(undefined), 'workspace_auto');
  assert.equal(normalizePermissionPolicy('trusted'), 'trusted');
  assert.throws(() => normalizePermissionPolicy('invalid-policy'));

  assert.equal(normalizeAutoCompactThreshold(0.755), 0.76);
  assert.throws(() => normalizeAutoCompactThreshold(0.5));
  assert.throws(() => normalizeAutoCompactThreshold(0.95));

  assert.deepEqual(normalizeStarterPrompts(['  Hello  ', 'Hello', '', 'World']), ['Hello', 'World']);
  assert.equal(parseHistoryAfterBound('2h') !== undefined, true);
  assert.equal(parseHistoryAfterBound('not-a-date'), undefined);

  assert.deepEqual(
    sanitizeContextRefsInput([
      { kind: 'file', id: 'src/index.ts', label: 'index.ts' },
      { kind: 'invalid', id: 'nope' },
    ]),
    [{ kind: 'file', id: 'src/index.ts', label: 'index.ts' }],
  );

  const envLines = formatRuntimeEnvironmentContext(
    {
      id: 'run-1',
      request: {
        kind: 'bot',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: {},
      },
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as Parameters<typeof formatRuntimeEnvironmentContext>[0],
    Date.UTC(2026, 11, 6, 12, 0, 0),
    '2026-12-06',
  );
  assert.ok(envLines.length >= 1 && envLines[0]!.includes('2026-12-06'));
});

test('bots/auto-compaction serializes concurrent in-flight compactions per session', async () => {
  const compactor = createBotAutoCompactor({
    store: {
      get: () => undefined,
      put: () => {},
      remove: () => {},
      list: () => [],
      transaction: <T>(fn: () => T) => fn(),
    } as unknown as Parameters<typeof createBotAutoCompactor>[0]['store'],
    memory: () => ({ items: [], essentialItems: [], epoch: 0, revision: 0 }),
    sessionMessages: () => [],
    latestSessionReportedTokens: () => undefined,
    writeMessage: () => {
      throw new Error('unexpected write');
    },
  });

  const events: string[] = [];
  let releaseFirst!: () => void;
  const firstReady = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = compactor.trackManualCompaction('sess-1', async () => {
    events.push('first:start');
    await firstReady;
    events.push('first:end');
    return 'ok-1';
  });

  const waiter = compactor.awaitInFlight('sess-1').then((waited) => {
    events.push(`waited:${waited}`);
    return waited;
  });

  const second = compactor.trackManualCompaction('sess-1', async () => {
    events.push('second:start');
    await Promise.resolve();
    events.push('second:end');
    return 'ok-2';
  });

  const third = compactor.trackManualCompaction('sess-1', async () => {
    events.push('third:start');
    events.push('third:end');
    return 'ok-3';
  });

  releaseFirst();
  assert.equal(await first, 'ok-1');
  assert.equal(await second, 'ok-2');
  assert.equal(await third, 'ok-3');
  assert.equal(await waiter, true);
  assert.deepEqual(events, [
    'first:start',
    'first:end',
    'second:start',
    'second:end',
    'third:start',
    'third:end',
    'waited:true',
  ]);
  assert.equal(await compactor.awaitInFlight('sess-1'), false);
});

test('flows submodules preserve validation, redaction, duration formatting, and re-exports', () => {
  assert.equal(typeof validateFlowDefinition, 'function');
  assert.equal(typeof recordFlowStep, 'function');
  assert.equal(typeof markFlowEarlyExit, 'function');
  assert.equal(formatDurationMs(undefined, undefined), '—');
  assert.equal(formatDurationMs(1_000, 3_500), '3s');
  assert.equal(formatDurationMs(1_000, 126_000), '2m 5s');
  assert.deepEqual(JSON.parse(redactFlowInput({ apiKey: 'sk-1234567890abcdef', query: 'hello' })), {
    apiKey: '[REDACTED]',
    query: 'hello',
  });
});
