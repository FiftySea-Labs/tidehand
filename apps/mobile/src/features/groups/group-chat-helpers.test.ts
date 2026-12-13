import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileAttentionItem } from '../attention/attentionStore';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupSession } from './groupChatStore';
import {
  buildGroupFallbackMentionItems,
  filterInlineGroupAttentions,
  formatGroupHeaderTitle,
  selectNextGroupSessionAfterDelete,
} from './group-chat-helpers';

test('buildGroupFallbackMentionItems prepends @all and flags lead member BOT', () => {
  const members = [
    { id: 'b1', name: 'Harbor', role: 'Architect', summary: 'System design' },
    { id: 'b2', name: 'Quill', role: 'Writer' },
  ] as unknown as MobileBotSummary[];

  const items = buildGroupFallbackMentionItems(members, 'b1');
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], { kind: 'all', id: '__all__', label: 'all', subtitle: '2' });
  assert.equal(items[1]?.lead, true);
  assert.equal(items[1]?.subtitle, 'System design');
  assert.equal(items[2]?.lead, false);
  assert.equal(items[2]?.subtitle, 'Writer');
});

test('formatGroupHeaderTitle switches between multi-session subtitle and member count', () => {
  assert.equal(
    formatGroupHeaderTitle({
      groupName: 'Design Review',
      fallbackGroupLabel: 'Group',
      activeSessionTitle: 'Sprint 4',
      sessionCount: 2,
      memberCount: 3,
    }),
    'Design Review · Sprint 4',
  );
  assert.equal(
    formatGroupHeaderTitle({
      groupName: 'Design Review',
      fallbackGroupLabel: 'Group',
      activeSessionTitle: 'Sprint 4',
      sessionCount: 1,
      memberCount: 3,
    }),
    'Design Review (3)',
  );
  assert.equal(
    formatGroupHeaderTitle({
      groupName: undefined,
      fallbackGroupLabel: '群聊',
      activeSessionTitle: '周会',
      sessionCount: 2,
      memberCount: 3,
    }),
    '群聊 · 周会',
  );
  assert.equal(
    formatGroupHeaderTitle({
      groupName: 'Design Review',
      fallbackGroupLabel: 'Group',
      activeSessionTitle: 'Design Review · Sprint 5',
      sessionCount: 2,
      memberCount: 3,
    }),
    'Design Review · Sprint 5',
  );
});

test('selectNextGroupSessionAfterDelete picks first remaining non-archived session', () => {
  const sessions = [
    { id: 's1', archived: false },
    { id: 's2', archived: true },
    { id: 's3', archived: false },
  ] as unknown as MobileGroupSession[];

  assert.equal(selectNextGroupSessionAfterDelete(sessions, 's1'), 's3');
  assert.equal(selectNextGroupSessionAfterDelete([sessions[0]!], 's1'), undefined);
});

test('filterInlineGroupAttentions keeps pending items matching live runs, message runs, or groupChatId', () => {
  const attentions = [
    { id: 'a1', status: 'pending', runId: 'live-1' },
    { id: 'a2', status: 'pending', runId: 'msg-1' },
    { id: 'a3', status: 'pending', runId: 'other', details: { groupChatId: 'grp-1' } },
    { id: 'a4', status: 'resolved', runId: 'live-1' },
    { id: 'a5', status: 'pending', runId: 'unrelated', details: { groupChatId: 'grp-2' } },
  ] as unknown as MobileAttentionItem[];

  const matched = filterInlineGroupAttentions({
    attentions,
    groupChatId: 'grp-1',
    liveRunIds: ['live-1'],
    messages: [{ runId: 'msg-1' }],
  });
  assert.deepEqual(
    matched.map((item) => item.id),
    ['a1', 'a2', 'a3'],
  );
});

test('filterInlineGroupAttentions isolates bubbled child approvals by groupSessionId in multi-session group chats', () => {
  const attentions = [
    {
      id: 'att-sess-a-child',
      status: 'pending',
      runId: 'run-flow-a',
      details: {
        flowId: 'flow-a',
        rootGroupChatId: 'grp-1',
        rootGroupSessionId: 'gsess-a',
      },
    },
    {
      id: 'att-sess-b-child',
      status: 'pending',
      runId: 'run-flow-b',
      details: {
        flowId: 'flow-b',
        rootGroupChatId: 'grp-1',
        rootGroupSessionId: 'gsess-b',
      },
    },
  ] as unknown as MobileAttentionItem[];

  const matchedA = filterInlineGroupAttentions({
    attentions,
    groupChatId: 'grp-1',
    groupSessionId: 'gsess-a',
    liveRunIds: [],
    messages: [],
  });
  assert.deepEqual(
    matchedA.map((item) => item.id),
    ['att-sess-a-child'],
  );
});
