import assert from 'node:assert/strict';
import test from 'node:test';
import type { UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';
import type { AttentionItem } from '../features/operations/live-types';
import { computeEntityAvatarStates } from '../shared/avatar/live-state';
import { computeEntityAttentionMap, computeWaitingEntityKeys } from './waiting-keys';

test('computeWaitingEntityKeys prefers unified inbox blocking/fix items over fallback attention scan', () => {
  const inbox = {
    items: [
      { blocking: true, group: 'call', entity: { kind: 'bot', id: 'bot-1' } },
      { blocking: false, group: 'fix', entity: { kind: 'flow', id: 'flow-2' } },
      { blocking: false, group: 'suggestion', entity: { kind: 'bot', id: 'bot-ignored' } },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const keys = computeWaitingEntityKeys({
    desktop: true,
    inbox,
    attentions: [],
    runs: [],
    isPendingAttention: () => true,
  });

  assert.deepEqual([...keys].sort(), ['bot:bot-1', 'flow:flow-2']);
});

test('computeWaitingEntityKeys falls back to run executor and attention details when inbox snapshot is absent', () => {
  const runs = [
    {
      id: 'run-group',
      request: { trigger: 'group_message', target: { groupChatId: 'grp-9' }, executor: { kind: 'bot', id: 'bot-a' } },
    },
    {
      id: 'run-flow',
      request: { trigger: 'manual', target: {}, executor: { kind: 'flow', id: 'flow-7' } },
    },
  ] as unknown as Run[];

  const attentions = [
    { id: 'a1', runId: 'run-group', status: 'pending' },
    { id: 'a2', runId: 'run-flow', status: 'pending' },
    { id: 'a3', status: 'pending', details: { botId: 'bot-detail' } },
    { id: 'a4', status: 'resolved', details: { botId: 'bot-done' } },
  ] as unknown as AttentionItem[];

  const keys = computeWaitingEntityKeys({
    desktop: true,
    inbox: undefined,
    attentions,
    runs,
    isPendingAttention: (item) => item.status === 'pending',
  });

  assert.deepEqual([...keys].sort(), ['bot:bot-detail', 'flow:flow-7', 'group:grp-9']);
  assert.equal(
    computeWaitingEntityKeys({ desktop: false, inbox: undefined, attentions, runs, isPendingAttention: () => true })
      .size,
    0,
  );
});

test('computeWaitingEntityKeys bubbles delegated child/grandchild approvals to their root entity', () => {
  const inbox = {
    items: [
      {
        blocking: true,
        group: 'call',
        entity: { kind: 'flow', id: 'flow-child' },
        payload: {
          attention: {
            id: 'att-child',
            runId: 'run-flow-1',
            details: { rootBotId: 'bot-root', rootSessionId: 'sess-root' },
          },
        },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const keysFromInbox = computeWaitingEntityKeys({
    desktop: true,
    inbox,
    attentions: [],
    runs: [],
    isPendingAttention: () => true,
  });
  assert.deepEqual([...keysFromInbox].sort(), ['bot:bot-root', 'flow:flow-child']);

  const keysFromFallback = computeWaitingEntityKeys({
    desktop: true,
    inbox: undefined,
    attentions: [
      {
        id: 'att-grandchild',
        runId: 'run-grandchild',
        status: 'pending',
        details: { botId: 'bot-grandchild', rootBotId: 'bot-root', rootSessionId: 'sess-root' },
      } as unknown as AttentionItem,
    ],
    runs: [],
    isPendingAttention: (item) => item.status === 'pending',
  });
  assert.deepEqual([...keysFromFallback].sort(), ['bot:bot-grandchild', 'bot:bot-root']);
});

test('computeEntityAttentionMap distinguishes decide vs fix tiers and drives waiting vs error avatar states', () => {
  const inbox = {
    items: [
      {
        id: 'i1',
        group: 'decide',
        kind: 'attention_approval',
        blocking: true,
        title: 'Approve command',
        summary: 'Run deploy script',
        createdAt: 1000,
        entity: { kind: 'bot', id: 'bot-decide' },
        sessionId: 'sess-1',
      },
      {
        id: 'i2',
        group: 'fix',
        kind: 'turn_failed',
        blocking: false,
        title: 'Turn failed',
        summary: 'Provider rate limit',
        createdAt: 2000,
        entity: { kind: 'bot', id: 'bot-fix' },
        sessionId: 'sess-2',
      },
      {
        id: 'i3',
        group: 'fix',
        kind: 'flow_failed',
        blocking: false,
        title: 'Flow failed',
        summary: 'Step 2 error',
        createdAt: 3000,
        entity: { kind: 'flow', id: 'flow-fix', runId: 'run-9' },
      },
      {
        id: 'i4',
        group: 'suggestion',
        kind: 'followup',
        blocking: false,
        title: 'Optional check-in',
        summary: 'Ignore in needs attention',
        createdAt: 4000,
        entity: { kind: 'bot', id: 'bot-suggestion' },
      },
    ],
  } as unknown as UnifiedInboxSnapshot;

  const map = computeEntityAttentionMap({
    desktop: true,
    inbox,
    attentions: [],
    runs: [],
    isPendingAttention: () => true,
  });

  assert.equal(map.get('bot:bot-decide')?.tier, 'decide');
  assert.equal(map.get('bot:bot-decide')?.chipKind, 'approval');
  assert.equal(map.get('bot:bot-fix')?.tier, 'fix');
  assert.equal(map.get('bot:bot-fix')?.chipKind, 'failed');
  assert.equal(map.get('flow:flow-fix')?.tier, 'fix');
  assert.equal(map.get('flow:flow-fix')?.runId, 'run-9');
  assert.equal(map.has('bot:bot-suggestion'), false);

  const states = computeEntityAvatarStates({
    bots: [{ id: 'bot-decide' }, { id: 'bot-fix' }, { id: 'bot-idle' }],
    flows: [{ id: 'flow-fix' }],
    groupChats: [{ id: 'grp-done', unreadCount: 2, memberBotIds: [] }],
    runs: [],
    waitingKeys: new Set(['bot:bot-decide', 'bot:bot-fix', 'flow:flow-fix']),
    attentionMap: map,
  });

  assert.equal(states.get('bot:bot-decide'), 'waiting');
  assert.equal(states.get('bot:bot-fix'), 'error');
  assert.equal(states.get('bot:bot-idle'), 'idle');
  assert.equal(states.get('flow:flow-fix'), 'error');
  assert.equal(states.get('group:grp-done'), 'done');
});
