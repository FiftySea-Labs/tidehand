import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatSessionModelBadge,
  partitionUnifiedSessions,
  sanitizeSessionPreviewText,
  type SessionHubItemLike,
  type SessionHubWorkspaceLike,
} from './session-hub';

function makeItem(overrides: Partial<SessionHubItemLike> & { sessionId: string }): SessionHubItemLike {
  return {
    kind: 'bot',
    entityId: 'bot-1',
    entityName: 'Dev Bot',
    title: `Session ${overrides.sessionId}`,
    purpose: 'chat',
    pinned: false,
    archived: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    turnCount: 2,
    runtimeSummary: {
      state: 'idle',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: false,
    },
    ...overrides,
  };
}

test('sanitizeSessionPreviewText strips markdown syntax and truncates cleanly', () => {
  assert.equal(
    sanitizeSessionPreviewText('**Done** check [PR #583](https://example.com) ```ts\nconst x = 1;\n```'),
    'Done check PR #583 [code]',
  );
  const longText = 'a'.repeat(200);
  const clipped = sanitizeSessionPreviewText(longText, 30);
  assert.equal(clipped.length, 30);
  assert.ok(clipped.endsWith('…'));
});

test('formatSessionModelBadge combines model and meaningful reasoning effort', () => {
  assert.equal(formatSessionModelBadge('Gemini 4 Neon', 'high'), 'Gemini 4 Neon · high');
  assert.equal(formatSessionModelBadge('Gemini 4 Neon', 'none'), 'Gemini 4 Neon');
  assert.equal(formatSessionModelBadge('', 'high'), undefined);
});

test('partitionUnifiedSessions retains attention/pinned items inside workspace groups while deduplicating recent', () => {
  const awaitingProject = makeItem({
    sessionId: 's-await',
    projectId: 'proj-1',
    projectName: 'TideHand',
    pinned: true,
    updatedAt: 5_000,
    runtimeSummary: { state: 'awaiting', queuedCount: 0, pendingAttentionCount: 1, unreadDone: false },
  });
  const pinnedGeneral = makeItem({
    sessionId: 's-pin',
    pinned: true,
    updatedAt: 4_000,
  });
  const recentChat = makeItem({
    sessionId: 's-recent',
    updatedAt: 3_000,
  });
  const readSchedule = makeItem({
    sessionId: 's-sched-read',
    purpose: 'schedule',
    updatedAt: 6_000,
  });
  const failedSchedule = makeItem({
    sessionId: 's-sched-err',
    purpose: 'schedule',
    updatedAt: 4_500,
    runtimeSummary: { state: 'error', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
  });

  const workspaces: SessionHubWorkspaceLike[] = [
    { id: 'unscoped_bots', kind: 'unscoped_bots', name: '', sessionCount: 3 },
    { id: 'proj-1', kind: 'project', name: 'TideHand', sessionCount: 1 },
  ];

  const partitioned = partitionUnifiedSessions(
    [awaitingProject, pinnedGeneral, recentChat, readSchedule, failedSchedule],
    workspaces,
    { statusFilter: 'active', groupBy: 'workspace', includeAutomation: false },
  );

  // Needs you surfaces awaiting + failed schedule (read schedule suppressed by default)
  assert.deepEqual(
    partitioned.needsAttention.map((i) => i.sessionId),
    ['s-await', 's-sched-err'],
  );
  // Pinned lists both pinned sessions
  assert.deepEqual(
    partitioned.pinned.map((i) => i.sessionId),
    ['s-await', 's-pin'],
  );
  // Recent excludes sessions already shown in Needs you / Pinned
  assert.deepEqual(
    partitioned.recent.map((i) => i.sessionId),
    ['s-recent'],
  );
  // Workspaces retain ownership visibility even when pinned/awaiting
  const tidehandGroup = partitioned.groups.find((g) => g.id === 'proj-1');
  assert.ok(tidehandGroup);
  assert.deepEqual(
    tidehandGroup.items.map((i) => i.sessionId),
    ['s-await'],
  );
  const unscopedGroup = partitioned.groups.find((g) => g.id === 'unscoped_bots');
  assert.ok(unscopedGroup);
  assert.equal(
    unscopedGroup.items.some((i) => i.sessionId === 's-sched-read'),
    false,
  );

  // Toggling includeAutomation surfaces read schedule
  const withAuto = partitionUnifiedSessions(
    [awaitingProject, pinnedGeneral, recentChat, readSchedule, failedSchedule],
    workspaces,
    { statusFilter: 'active', groupBy: 'workspace', includeAutomation: true },
  );
  assert.equal(
    withAuto.recent.some((i) => i.sessionId === 's-sched-read'),
    true,
  );
});

test('partitionUnifiedSessions keys legacy fallback items by entityId so shared __default__ sentinel never collides', () => {
  const botA = makeItem({
    entityId: 'bot-a',
    sessionId: '__default__',
    title: 'Bot A',
    runtimeSummary: {
      state: 'unread_done',
      queuedCount: 0,
      pendingAttentionCount: 0,
      hasUnreadMessage: true,
      unreadDone: true,
    },
    updatedAt: 9_000,
  });
  const botB = makeItem({
    entityId: 'bot-b',
    sessionId: '__default__',
    title: 'Bot B',
    runtimeSummary: {
      state: 'idle',
      queuedCount: 0,
      pendingAttentionCount: 0,
      hasUnreadMessage: false,
      unreadDone: false,
    },
    updatedAt: 8_000,
  });

  const partitioned = partitionUnifiedSessions(
    [botA, botB],
    [{ id: 'unscoped_bots', kind: 'unscoped_bots', name: 'BOT', sessionCount: 2 }],
  );
  assert.deepEqual(
    partitioned.needsAttention.map((i) => i.entityId),
    ['bot-a'],
  );
  assert.deepEqual(
    partitioned.recent.map((i) => i.entityId),
    ['bot-b'],
    'Bot B with __default__ sentinel must NOT be deduplicated against Bot A',
  );
});
