import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_RECENT_SESSIONS_LIMIT,
  EXPANDED_RECENT_SESSIONS_LIMIT,
  formatSessionCardTime,
  formatSessionModelBadge,
  partitionUnifiedSessions,
  resolveSessionCardSnippet,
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

test('formatSessionModelBadge combines model and meaningful reasoning effort and filters opaque UUID/pool IDs', () => {
  assert.equal(formatSessionModelBadge('Gemini 4 Neon', 'high'), 'Gemini 4 Neon · high');
  assert.equal(formatSessionModelBadge('Gemini 4 Neon', 'none'), 'Gemini 4 Neon');
  assert.equal(formatSessionModelBadge('', 'high'), undefined);
  assert.equal(formatSessionModelBadge('d7159f85-39bc-4416-b2a9-97a1bcdef012', 'high'), undefined);
  assert.equal(formatSessionModelBadge('pool-deadbeef1234567890', 'medium'), undefined);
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
  assert.equal(partitioned.recentTotal, 1);
});

test('partitionUnifiedSessions reports recentTotal, defaults to 5 rows, and preserves selectedSessionKey visibility', () => {
  assert.equal(DEFAULT_RECENT_SESSIONS_LIMIT, 5);
  assert.equal(EXPANDED_RECENT_SESSIONS_LIMIT, 20);
  const items = Array.from({ length: 12 }, (_, idx) =>
    makeItem({
      sessionId: `s-${idx + 1}`,
      updatedAt: 100_000 - idx * 1_000,
    }),
  );
  const partitioned = partitionUnifiedSessions(items, [], {
    recentLimit: DEFAULT_RECENT_SESSIONS_LIMIT,
    selectedSessionKey: 'bot:bot-1:s-9',
  });
  assert.equal(partitioned.recentTotal, 12);
  assert.equal(partitioned.hasMoreRecent, true);
  assert.equal(partitioned.recent.length, 5);
  assert.equal(
    partitioned.recent.some((i) => i.sessionId === 's-9'),
    true,
    'currently selected session beyond default recent cap must stay visible',
  );

  const expanded = partitionUnifiedSessions(items, [], {
    recentLimit: EXPANDED_RECENT_SESSIONS_LIMIT,
  });
  assert.equal(expanded.recentTotal, 12);
  assert.equal(expanded.recent.length, 12);
  assert.equal(expanded.hasMoreRecent, false);
});

test('formatSessionCardTime renders unified relative and calendar timestamps across boundaries', () => {
  const now = new Date(2026, 11, 30, 8, 0, 0).getTime(); // 2026-12-30 08:00 local
  const labels = { justNow: 'Just now', yesterday: 'Yesterday' };
  assert.equal(formatSessionCardTime(Number.NaN, now, labels), '');
  assert.equal(formatSessionCardTime(0, now, labels), '');
  assert.equal(formatSessionCardTime(-100, now, labels), '');
  assert.equal(formatSessionCardTime(now - 2 * 60_000, now, labels), 'Just now');
  assert.equal(formatSessionCardTime(now - 18 * 60_000, now, labels), '18m');
  assert.equal(formatSessionCardTime(now - 5 * 3_600_000, now, labels), '5h');
  assert.equal(formatSessionCardTime(new Date(2026, 11, 29, 1, 0, 0).getTime(), now, labels), 'Yesterday');
  // 23:00 two calendar days ago (33 hours prior) must report '2d', never '1d'
  assert.equal(formatSessionCardTime(new Date(2026, 11, 28, 23, 0, 0).getTime(), now, labels), '2d');
  assert.equal(formatSessionCardTime(now - 6 * 86_400_000, now, labels), '6d');
  assert.equal(formatSessionCardTime(new Date(2026, 9, 5, 10, 0, 0).getTime(), now, labels), '10/5');
  assert.equal(formatSessionCardTime(new Date(2025, 10, 12, 10, 0, 0).getTime(), now, labels), '2025/11/12');
});

test('resolveSessionCardSnippet deduplicates user title echoes, prefixes non-echo user turns, and prioritizes errors', () => {
  const labels = {
    youPrefix: 'You: ',
    sentNoReply: 'Sent · No reply yet',
    generatingReply: 'Generating reply…',
    waitingForYou: 'Waiting for your confirmation…',
  };

  // Exact echo on idle turn -> status hint instead of duplicating title
  const echoIdle = resolveSessionCardSnippet(
    makeItem({
      sessionId: 'e1',
      title: 'The turret clip snapped off #2',
      lastMessagePreview: 'The turret clip snapped off',
      lastMessageRole: 'user',
    }),
    labels,
  );
  assert.deepEqual(echoIdle, { text: 'Sent · No reply yet', tone: 'muted' });

  // Echo while running -> generating hint
  const echoRunning = resolveSessionCardSnippet(
    makeItem({
      sessionId: 'e2',
      title: 'The turret clip snapped off',
      lastMessagePreview: 'The turret clip snapped off',
      lastMessageRole: 'user',
      runtimeSummary: { state: 'running', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
    }),
    labels,
  );
  assert.deepEqual(echoRunning, { text: 'Generating reply…', tone: 'muted' });

  // Distinct user message -> You: prefix
  const distinctUser = resolveSessionCardSnippet(
    makeItem({
      sessionId: 'e3',
      title: 'Turret clip repair',
      lastMessagePreview: 'Please export STL with 0.2mm tolerance',
      lastMessageRole: 'user',
    }),
    labels,
  );
  assert.deepEqual(distinctUser, { text: 'You: Please export STL with 0.2mm tolerance', tone: 'normal' });

  // Short topic title followed by a real user follow-up starting with the topic word must NOT be swallowed as an echo
  const shortTitleFollowup = resolveSessionCardSnippet(
    makeItem({
      sessionId: 'e3b',
      title: 'TideHand',
      lastMessagePreview: 'TideHand release checklist looks good, please deploy to production now',
      lastMessageRole: 'user',
    }),
    labels,
  );
  assert.deepEqual(shortTitleFollowup, {
    text: 'You: TideHand release checklist looks good, please deploy to production now',
    tone: 'normal',
  });

  // Ellipsis-truncated title prefix of first user message still deduplicates cleanly
  const truncatedTitleEcho = resolveSessionCardSnippet(
    makeItem({
      sessionId: 'e3c',
      title: 'The turret clip snapped…',
      lastMessagePreview: 'The turret clip snapped off while assembling the top housing',
      lastMessageRole: 'user',
    }),
    labels,
  );
  assert.deepEqual(truncatedTitleEcho, { text: 'Sent · No reply yet', tone: 'muted' });

  // Error state takes precedence
  const errorCase = resolveSessionCardSnippet(
    makeItem({
      sessionId: 'e4',
      title: 'Broken run',
      lastMessagePreview: 'Some text',
      lastMessageRole: 'user',
      runtimeSummary: { state: 'error', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
    }),
    { ...labels, formattedError: 'Provider rate limit exceeded' },
  );
  assert.deepEqual(errorCase, { text: 'Provider rate limit exceeded', tone: 'error' });
});
