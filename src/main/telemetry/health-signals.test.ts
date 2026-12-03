import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeTelemetryEvent } from '@tidehand/telemetry';
import type { Run } from '../../shared/host';
import {
  buildDailyRuntimeHealthEvent,
  buildRemoteConnectHealthEvent,
  buildRunHealthEvents,
  buildStartupHealthEvent,
  buildUncleanExitEvent,
  classifyToolCategory,
  mapProviderType,
} from './health-signals';

test('health-signals: maps unclean exit and ignores clean/sleep exits', () => {
  assert.equal(
    buildUncleanExitEvent({ pid: 1, version: '0.1.0', startedAt: '', heartbeatAt: '', kind: 'clean' }, 0),
    null,
  );
  assert.equal(
    buildUncleanExitEvent({ pid: 1, version: '0.1.0', startedAt: '', heartbeatAt: '', kind: 'sleep-os-reboot' }, 0),
    null,
  );

  const abnormal = buildUncleanExitEvent(
    { pid: 1, version: '0.1.0', startedAt: '', heartbeatAt: '', kind: 'abnormal-crash-or-hang' },
    2,
    1_760_000_000_000,
  );
  assert.ok(abnormal);
  assert.ok(sanitizeTelemetryEvent(abnormal));
  assert.equal(abnormal.name, 'health_unclean_exit');
});

test('health-signals: maps BOT runs, Flow runs, and slow/failed tool calls without leaking custom names', () => {
  const botRun: Run = {
    id: 'run-1',
    version: 1,
    request: {
      requestId: 'req-1',
      executor: { kind: 'bot', id: 'bot-secret-name' },
      trigger: 'bot_message',
      target: { sessionId: 'sess-1' },
      input: { text: 'Confidential prompt with sk-ant-secret123456' },
    },
    status: 'failed',
    lastSeq: 5,
    createdAt: 1_760_000_000_000,
    startedAt: 1_760_000_000_000,
    endedAt: 1_760_000_008_000,
    text: '',
    timing: { ttftMs: 420, durationMs: 8_000 },
    actualModel: { provider: 'anthropic-oauth', modelId: 'claude-sonnet-4' },
    error: 'MODEL_RATE_LIMITED',
    errorDetail: { errRef: 'model/HTTP_429', reason: 'quota for alice@example.com exceeded' },
    steps: [
      {
        id: 's1',
        kind: 'tool',
        name: 'mcp__private_crm__search_customer',
        label: 'Search private CRM',
        status: 'failed',
        startedAt: 1_760_000_001_000,
        endedAt: 1_760_000_002_500,
        error: 'MCP_TIMEOUT',
      },
      {
        id: 's2',
        kind: 'tool',
        name: 'browser_navigate',
        label: 'Open internal wiki',
        status: 'confirmed',
        startedAt: 1_760_000_002_500,
        endedAt: 1_760_000_008_000,
      },
    ],
  };

  const events = buildRunHealthEvents(botRun, 1_760_000_010_000);
  assert.equal(events.length, 3);
  for (const ev of events) {
    assert.ok(sanitizeTelemetryEvent(ev), `Event ${ev.name} must pass strict allowlist`);
  }
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('private_crm'), false);
  assert.equal(serialized.includes('bot-secret-name'), false);
  assert.equal(serialized.includes('alice@example.com'), false);
  assert.equal(serialized.includes('sk-ant-secret123456'), false);

  assert.equal(events[0]?.name, 'health_turn_outcome');
  assert.equal(events[1]?.name, 'health_tool_execution');
  assert.equal(events[2]?.name, 'health_tool_execution');
  assert.equal(classifyToolCategory(botRun.steps![0]!), 'mcp');
  assert.equal(classifyToolCategory(botRun.steps![1]!), 'browser');
  assert.equal(mapProviderType({ provider: 'codex-cli' }), 'codex');

  // Flow run mapping
  const flowRun: Run = {
    ...botRun,
    request: {
      ...botRun.request,
      executor: { kind: 'flow', id: 'flow-1' },
      trigger: 'flow_manual',
      origin: { kind: 'webhook' },
    },
    status: 'succeeded',
    steps: [],
    error: undefined,
    errorDetail: undefined,
  };
  const flowEvents = buildRunHealthEvents(flowRun, 1_760_000_010_000);
  assert.equal(flowEvents.length, 1);
  assert.equal(flowEvents[0]?.name, 'health_flow_run');
  assert.ok(sanitizeTelemetryEvent(flowEvents[0]));
});

test('health-signals: maps startup, remote connect, and daily runtime summaries cleanly', () => {
  const startup = buildStartupHealthEvent({ startKind: 'cold', readyMs: 1240, rosetta: false }, 1_760_000_000_000);
  assert.ok(sanitizeTelemetryEvent(startup));

  const remoteFail = buildRemoteConnectHealthEvent(
    {
      route: 'relay',
      outcome: 'failed',
      isReconnect: true,
      totalMs: 3200,
      error: new Error('E2EE handshake signature invalid for https://secret-host.local:8443'),
      networkType: 'wifi',
    },
    1_760_000_000_000,
  );
  assert.ok(sanitizeTelemetryEvent(remoteFail));
  assert.equal(JSON.stringify(remoteFail).includes('secret-host.local'), false);
  assert.equal(remoteFail.name === 'health_remote_connect' ? remoteFail.props.failStage : undefined, 'e2ee');

  const runtimeEv = buildDailyRuntimeHealthEvent(
    {
      generatedAt: 1_760_000_000_000,
      totalSpans: 10,
      entries: [
        {
          category: 'ipc',
          name: 'runs.list',
          count: 8,
          errorCount: 1,
          errorRate: 0.125,
          p50Ms: 10,
          p95Ms: 600,
          maxMs: 800,
        },
        {
          category: 'slow_op',
          name: 'sqlite',
          count: 2,
          errorCount: 0,
          errorRate: 0,
          p50Ms: 200,
          p95Ms: 300,
          maxMs: 320,
        },
      ],
    },
    18.4,
    245,
    12,
    1_760_000_000_000,
  );
  assert.ok(sanitizeTelemetryEvent(runtimeEv));
});
