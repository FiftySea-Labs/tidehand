import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import { findFailedStepAnchor, resolveRunRetryStrategy } from './run-detail-utils';

function makeRun(overrides: Omit<Partial<Run>, 'request'> & { request?: Partial<Run['request']> } = {}): Run {
  const { request: reqOverrides, ...rest } = overrides;
  return {
    id: 'run-1',
    version: 1,
    status: 'failed',
    error: 'EXECUTION_FAILED',
    lastSeq: 1,
    createdAt: 1_000,
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
      ...reqOverrides,
    },
    ...rest,
  } as Run;
}

test('resolveRunRetryStrategy routes schedule and schedule_trial runs to schedules.runNow instead of conversations.retry', () => {
  const trialRun = makeRun({
    status: 'interrupted',
    error: 'APP_INTERRUPTED',
    request: {
      trigger: 'schedule_trial',
      origin: { scheduleId: 'sched-poem' },
      target: { sessionId: 'sess-1' },
    },
  });
  assert.deepEqual(resolveRunRetryStrategy({ run: trialRun, isActive: false }), {
    kind: 'schedule',
    scheduleId: 'sched-poem',
  });

  const scheduledRun = makeRun({
    request: {
      trigger: 'schedule',
      origin: { scheduleId: 'sched-morning' },
      target: { sessionId: 'sess-1' },
    },
  });
  assert.deepEqual(resolveRunRetryStrategy({ run: scheduledRun, isActive: false }), {
    kind: 'schedule',
    scheduleId: 'sched-morning',
  });

  // Missing scheduleId on a BOT schedule run must NOT fall back to conversations.retry.
  const orphanedScheduleBotRun = makeRun({
    request: {
      trigger: 'schedule_trial',
      origin: {},
      target: { sessionId: 'sess-1' },
    },
  });
  assert.equal(resolveRunRetryStrategy({ run: orphanedScheduleBotRun, isActive: false }), undefined);

  // Archived BOT disables schedule retry.
  assert.equal(resolveRunRetryStrategy({ run: trialRun, isActive: false, botArchived: true }), undefined);
});

test('resolveRunRetryStrategy allows conversation retry only for interactive bot_message runs and hides Retry for non-retryable triggers', () => {
  assert.deepEqual(resolveRunRetryStrategy({ run: makeRun(), isActive: false }), {
    kind: 'conversation',
    botId: 'bot-1',
    sessionId: 'sess-1',
  });

  for (const trigger of [
    'proactive',
    'follow_up',
    'object_call',
    'group_message',
    'memory_review',
    'memory_curation',
  ] as const) {
    assert.equal(
      resolveRunRetryStrategy({
        run: makeRun({ request: { trigger, target: { sessionId: 'sess-1' } } }),
        isActive: false,
      }),
      undefined,
      `trigger ${trigger} must not expose conversations.retry`,
    );
  }

  // Delegation wakeup runs share trigger='bot_message' without user message/text and must NOT expose Retry.
  assert.equal(
    resolveRunRetryStrategy({
      run: makeRun({
        request: {
          trigger: 'bot_message',
          origin: { delegationWakeup: true },
          target: { sessionId: 'sess-1' },
        },
      }),
      isActive: false,
    }),
    undefined,
  );

  // Active runs never allow direct retry.
  assert.equal(resolveRunRetryStrategy({ run: makeRun({ status: 'running' }), isActive: true }), undefined);

  // Flow runs support flow reuse or custom embedded rerun handler.
  const flowRun = makeRun({
    request: { trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-1' }, target: {} },
  });
  assert.deepEqual(resolveRunRetryStrategy({ run: flowRun, isActive: false }), { kind: 'flow' });
  assert.deepEqual(resolveRunRetryStrategy({ run: flowRun, isActive: false, hasCustomRerun: true }), {
    kind: 'custom',
  });
  assert.equal(resolveRunRetryStrategy({ run: flowRun, isActive: false, flowArchived: true }), undefined);
});

test('findFailedStepAnchor does not misattribute APP_INTERRUPTED or self-recovered tool calls to earlier failed steps', () => {
  // Early schema failure recovered on attempt 3, then APP_INTERRUPTED later.
  const interruptedAfterRecovery = makeRun({
    status: 'interrupted',
    error: 'APP_INTERRUPTED',
    steps: [
      {
        id: 's1',
        name: 'mcp_notion_query',
        label: 'Notion · notion-query-data-sources',
        status: 'failed',
        error: 'MCP_INVALID_TOOL_INPUT',
      },
      {
        id: 's2',
        name: 'mcp_notion_query',
        label: 'Notion · notion-query-data-sources',
        status: 'failed',
        error: 'MCP_INVALID_TOOL_INPUT',
      },
      { id: 's3', name: 'mcp_notion_query', label: 'Notion · notion-query-data-sources', status: 'confirmed' },
      { id: 's4', name: 'web_search', label: 'Search web', status: 'confirmed' },
    ],
  });
  assert.equal(findFailedStepAnchor(interruptedAfterRecovery), undefined);

  // APP_INTERRUPTED while a tool was genuinely in-flight (`unknown`) still anchors to that step.
  const interruptedInFlight = makeRun({
    status: 'interrupted',
    error: 'APP_INTERRUPTED',
    steps: [
      { id: 's1', name: 'mcp_notion_query', label: 'Notion · query', status: 'failed' },
      { id: 's2', name: 'mcp_notion_create', label: 'Notion · create-pages', status: 'unknown' },
    ],
  });
  assert.deepEqual(findFailedStepAnchor(interruptedInFlight), {
    key: 'step:s2',
    label: 'Notion · create-pages',
    kind: 'step',
  });

  // Non-APP_INTERRUPTED failure where an early tool error later self-recovered returns undefined.
  const recoveredToolBeforeModelTimeout = makeRun({
    status: 'failed',
    error: 'MODEL_PROTOCOL_TIMEOUT',
    steps: [
      { id: 's1', name: 'mcp_notion_query', label: 'Notion · query', status: 'failed' },
      { id: 's2', name: 'mcp_notion_query', label: 'Notion · query', status: 'confirmed' },
    ],
  });
  assert.equal(findFailedStepAnchor(recoveredToolBeforeModelTimeout), undefined);

  // Unrecovered final tool failure anchors to the LAST failed step rather than an earlier one.
  const unrecoveredTerminalFailure = makeRun({
    status: 'failed',
    error: 'EXECUTION_FAILED',
    steps: [
      { id: 's1', name: 'web_fetch', label: 'Fetch page', status: 'failed' },
      { id: 's2', name: 'web_fetch', label: 'Fetch page', status: 'confirmed' },
      { id: 's3', name: 'mcp_notion_create', label: 'Notion · create-pages', status: 'failed' },
    ],
  });
  assert.deepEqual(findFailedStepAnchor(unrecoveredTerminalFailure), {
    key: 'step:s3',
    label: 'Notion · create-pages',
    kind: 'step',
  });
});
