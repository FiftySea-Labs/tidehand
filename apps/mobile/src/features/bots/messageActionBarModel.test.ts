import test from 'node:test';
import assert from 'node:assert/strict';
import type { MobileChatMessage } from './botChatStore';
import type { MobileGroupMessage } from '../groups/groupChatStore';
import {
  buildBotMessageActions,
  buildGroupMessageActions,
  formatMobileMessageShareText,
  isBotOverflowActionDestructive,
} from './messageActionBarModel';

function makeBotMsg(overrides: Partial<MobileChatMessage> = {}): MobileChatMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    text: 'Here is the summary.',
    createdAt: Date.now(),
    runId: 'run-1',
    ...overrides,
  };
}

function makeGroupMsg(overrides: Partial<MobileGroupMessage> = {}): MobileGroupMessage {
  return {
    id: 'gmsg-1',
    seq: 1,
    sender: { kind: 'bot', botId: 'bot-a', displayName: 'Analyst' },
    text: 'Group reply content.',
    createdAt: Date.now(),
    runId: 'grun-1',
    ...overrides,
  };
}

test('formatMobileMessageShareText resolves structured mention tokens and trims whitespace', () => {
  assert.equal(
    formatMobileMessageShareText('  Hello @[Scout](bot:b1) check @[app.ts](file:src/app.ts)  '),
    'Hello @Scout check @app.ts',
  );
  assert.equal(formatMobileMessageShareText('   '), '');
  assert.equal(formatMobileMessageShareText(undefined), '');
});

test('buildBotMessageActions produces desktop-aligned primary and overflow actions for interactive assistant replies', () => {
  const plan = buildBotMessageActions({
    message: makeBotMsg(),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.deepEqual(plan.primary, ['copy', 'reply', 'regenerate', 'share', 'more']);
  assert.deepEqual(plan.overflow, ['select_text', 'read_aloud', 'inspect_run', 'fork', 'side_question', 'delete']);
});

test('buildBotMessageActions hides regenerate for automated trigger assistant messages while keeping run inspection', () => {
  const plan = buildBotMessageActions({
    message: makeBotMsg({
      trigger: { kind: 'schedule', sourceId: 'sched-1', label: 'Daily digest' },
    }),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.deepEqual(plan.primary, ['copy', 'reply', 'share', 'more']);
  assert.deepEqual(plan.overflow, ['select_text', 'read_aloud', 'inspect_run', 'fork', 'side_question', 'delete']);
});

test('buildBotMessageActions produces right-aligned 4-item bar and overflow for user messages', () => {
  const plan = buildBotMessageActions({
    message: makeBotMsg({ role: 'user', runId: undefined, text: 'Run the report' }),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.deepEqual(plan.primary, ['copy', 'reply', 'edit', 'more']);
  assert.deepEqual(plan.overflow, ['select_text', 'side_question', 'fork', 'rewind', 'delete']);
  assert.equal(isBotOverflowActionDestructive('select_text'), false);
  assert.equal(isBotOverflowActionDestructive('rewind'), true);
  assert.equal(isBotOverflowActionDestructive('delete'), true);
  assert.equal(isBotOverflowActionDestructive('fork'), false);
});

test('buildBotMessageActions suppresses mutating actions during streaming', () => {
  const assistantPlan = buildBotMessageActions({
    message: makeBotMsg(),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: true,
    hasBotAndSession: true,
  });
  assert.deepEqual(assistantPlan.primary, ['copy', 'reply', 'share', 'more']);
  assert.deepEqual(assistantPlan.overflow, ['select_text', 'read_aloud', 'inspect_run', 'fork', 'side_question']);

  const userPlan = buildBotMessageActions({
    message: makeBotMsg({ role: 'user', runId: undefined }),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: true,
    hasBotAndSession: true,
  });
  assert.deepEqual(userPlan.primary, ['copy', 'reply', 'more']);
  assert.deepEqual(userPlan.overflow, ['select_text', 'side_question', 'fork']);
});

test('buildBotMessageActions keeps Select text and Read aloud available in read-only mode', () => {
  const readOnlyReadable = buildBotMessageActions({
    message: makeBotMsg({ runId: undefined }),
    canChat: false,
    canCreateSession: false,
    allowManageV1: false,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.deepEqual(readOnlyReadable.primary, ['copy', 'share', 'more']);
  assert.deepEqual(readOnlyReadable.overflow, ['select_text', 'read_aloud']);

  const readOnlyCodeOnly = buildBotMessageActions({
    message: makeBotMsg({ runId: undefined, text: '```ts\nconst x = 1;\n```' }),
    canChat: false,
    canCreateSession: false,
    allowManageV1: false,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.deepEqual(readOnlyCodeOnly.primary, ['copy', 'share', 'more']);
  assert.deepEqual(readOnlyCodeOnly.overflow, ['select_text']);
});

test('buildBotMessageActions returns empty actions for outbox, pending, system, compaction, and delegation messages', () => {
  for (const msg of [
    makeBotMsg({ role: 'user', outboxEntryId: 'outbox-1' }),
    makeBotMsg({ id: 'local-1', role: 'user', pending: true, runId: undefined }),
    makeBotMsg({ role: 'system' }),
    makeBotMsg({ kind: 'compaction' }),
    makeBotMsg({ kind: 'delegation_result' }),
  ]) {
    const plan = buildBotMessageActions({
      message: msg,
      canChat: true,
      canCreateSession: true,
      allowManageV1: true,
      isStreaming: false,
      hasBotAndSession: true,
    });
    assert.deepEqual(plan.primary, []);
    assert.deepEqual(plan.overflow, []);
  }
});

test('buildBotMessageActions omits copy and share on attachment-only messages while keeping reply', () => {
  const plan = buildBotMessageActions({
    message: makeBotMsg({
      role: 'user',
      text: '   ',
      runId: undefined,
      attachments: [{ id: 'a1', name: 'chart.png', mimeType: 'image/png', bytes: 1200 }],
    }),
    canChat: true,
    canCreateSession: false,
    allowManageV1: false,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.deepEqual(plan.primary, ['reply', 'edit', 'more']);
  assert.deepEqual(plan.overflow, ['rewind']);
});

test('buildGroupMessageActions aligns BOT and user bars with Desktop and respects writable permission', () => {
  const botWritable = buildGroupMessageActions({ message: makeGroupMsg(), writable: true });
  assert.deepEqual(botWritable.primary, ['copy', 'reply', 'retry', 'read_aloud', 'share', 'select_text']);

  const botReadOnly = buildGroupMessageActions({ message: makeGroupMsg(), writable: false });
  assert.deepEqual(botReadOnly.primary, ['copy', 'read_aloud', 'share', 'select_text']);

  const userWritable = buildGroupMessageActions({
    message: makeGroupMsg({ sender: { kind: 'user', displayName: 'Alex' }, runId: undefined }),
    writable: true,
  });
  assert.deepEqual(userWritable.primary, ['copy', 'reply', 'select_text']);

  const userReadOnly = buildGroupMessageActions({
    message: makeGroupMsg({ sender: { kind: 'user', displayName: 'Alex' }, runId: undefined }),
    writable: false,
  });
  assert.deepEqual(userReadOnly.primary, ['copy', 'select_text']);

  const systemMsg = buildGroupMessageActions({
    message: makeGroupMsg({ sender: { kind: 'system', displayName: 'System' } }),
    writable: true,
  });
  assert.deepEqual(systemMsg.primary, []);
});

test('buildBotMessageActions never duplicates inline actions inside overflow sheet', () => {
  const assistantPlan = buildBotMessageActions({
    message: makeBotMsg(),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: false,
    hasBotAndSession: true,
  });
  const userPlan = buildBotMessageActions({
    message: makeBotMsg({ role: 'user', runId: undefined }),
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: false,
    hasBotAndSession: true,
  });

  for (const plan of [assistantPlan, userPlan]) {
    const primarySet = new Set<string>(plan.primary);
    for (const overflowAction of plan.overflow) {
      assert.equal(primarySet.has(overflowAction), false);
    }
    assert.equal(plan.primary.includes('more'), plan.overflow.length > 0);
  }
});
