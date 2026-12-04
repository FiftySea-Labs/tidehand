import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../src/shared/host';
import {
  formatInlinePreviewText,
  formatQueuedRunPreview,
  isUserQueuedMessageRun,
} from '../src/renderer/features/bots/queued-run-utils';

function makeRun(overrides: Partial<Run> & { request?: Partial<Run['request']> }): Run {
  return {
    id: 'run-1',
    status: 'queued',
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
    ...overrides,
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Hello' },
      ...(overrides.request ?? {}),
    },
  };
}

test('isUserQueuedMessageRun keeps user-authored queued turns and excludes system wakeups', () => {
  assert.equal(isUserQueuedMessageRun(makeRun({})), true);
  assert.equal(isUserQueuedMessageRun(makeRun({ status: 'running' })), false);
  assert.equal(
    isUserQueuedMessageRun(
      makeRun({
        request: {
          trigger: 'bot_message',
          origin: { delegationWakeup: true, targetBotName: 'Worker' },
          input: { instruction: 'Background task finished' },
        },
      }),
    ),
    false,
  );
  assert.equal(
    isUserQueuedMessageRun(
      makeRun({
        request: {
          trigger: 'bot_message',
          origin: { kind: 'wait_wake' },
          input: { instruction: 'Wait condition fired' },
        },
      }),
    ),
    false,
  );
  assert.equal(
    isUserQueuedMessageRun(
      makeRun({
        request: {
          trigger: 'schedule',
          input: { instruction: 'Daily check' },
        },
      }),
    ),
    false,
  );
});

test('formatInlinePreviewText and formatQueuedRunPreview strip markdown syntax and never leave empty fallback', () => {
  assert.equal(
    formatInlinePreviewText('只读能力探测。**本任务不写入任何 Notion 页面**\n请按 `JSON` 返回'),
    '只读能力探测。本任务不写入任何 Notion 页面 请按 JSON 返回',
  );
  assert.equal(
    formatQueuedRunPreview(makeRun({ request: { input: { instruction: '## Summary\n**Done**' } } })),
    'Summary Done',
  );
  assert.equal(
    formatQueuedRunPreview(makeRun({ request: { input: {}, inputRefs: ['att-1', 'att-2'] } })),
    '[2 attachments]',
  );
});
