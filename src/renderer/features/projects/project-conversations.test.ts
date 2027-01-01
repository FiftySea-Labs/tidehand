import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProjectConversationSummary } from './live-types';
import {
  buildProjectConversationNoteFileName,
  isProjectSessionEmptyForCreation,
  partitionProjectConversations,
  resolveBotSessionVersion,
  resolveDefaultProjectSessionId,
  resolveFallbackSessionAfterRemoval,
} from './project-conversations';

function makeConv(overrides: Partial<ProjectConversationSummary> & { sessionId: string }): ProjectConversationSummary {
  return {
    kind: 'bot',
    entityId: 'bot-1',
    entityName: 'Lead BOT',
    title: 'Conversation',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    messageCount: 2,
    referencedRelPaths: [],
    hasHandoffSummary: false,
    purpose: 'chat',
    archived: false,
    pinned: false,
    ...overrides,
  };
}

describe('project-conversations helpers', () => {
  it('detects empty live chats while allowing creation from archived, system, or active-run sessions', () => {
    assert.equal(isProjectSessionEmptyForCreation(undefined), true);
    assert.equal(isProjectSessionEmptyForCreation(makeConv({ sessionId: 's1', messageCount: 0 })), true);
    assert.equal(isProjectSessionEmptyForCreation(makeConv({ sessionId: 's2', messageCount: 1 })), false);
    assert.equal(
      isProjectSessionEmptyForCreation(makeConv({ sessionId: 's3', messageCount: 0, archived: true })),
      false,
    );
    assert.equal(
      isProjectSessionEmptyForCreation(makeConv({ sessionId: 's4', messageCount: 0, purpose: 'call' })),
      false,
    );
    assert.equal(
      isProjectSessionEmptyForCreation(
        makeConv({
          sessionId: 's5',
          messageCount: 0,
          runtimeSummary: { state: 'running', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
        }),
      ),
      false,
    );
  });

  it('resolves default and fallback sessions while skipping archived and automation records', () => {
    const list = [
      makeConv({ sessionId: 'sys-1', purpose: 'call', updatedAt: 500 }),
      makeConv({ sessionId: 'arch-1', archived: true, updatedAt: 400 }),
      makeConv({ sessionId: 'chat-1', updatedAt: 300 }),
      makeConv({ sessionId: 'chat-2', updatedAt: 200 }),
      makeConv({ sessionId: 'grp-1', kind: 'group', entityId: 'g-1', entityName: 'Desk', updatedAt: 600 }),
    ];

    assert.equal(resolveDefaultProjectSessionId(list, { kind: 'bot', id: 'bot-1' }), 'chat-1');
    assert.equal(resolveDefaultProjectSessionId(list, { kind: 'group', id: 'g-1' }), 'grp-1');
    assert.equal(resolveFallbackSessionAfterRemoval(list, 'chat-1', { kind: 'bot', id: 'bot-1' }), 'chat-2');
    assert.equal(resolveFallbackSessionAfterRemoval(list, 'grp-1', { kind: 'group', id: 'g-1' }), undefined);
  });

  it('partitions conversations into counts, pinned, recency buckets, system records, archived, and removable empty chats', () => {
    const now = new Date('2026-12-20T18:00:00Z').getTime();
    const hourAgo = now - 3_600_000;
    const threeDaysAgo = now - 3 * 86_400_000;
    const twentyDaysAgo = now - 20 * 86_400_000;

    const list: ProjectConversationSummary[] = [
      makeConv({
        sessionId: 'pinned-run',
        title: 'Pinned Active',
        pinned: true,
        updatedAt: hourAgo,
        runtimeSummary: { state: 'running', queuedCount: 1, pendingAttentionCount: 0, unreadDone: false },
      }),
      makeConv({
        sessionId: 'today-attn',
        title: 'Needs Approval',
        updatedAt: hourAgo - 10_000,
        referencedRelPaths: ['04-Research/report.pdf'],
        runtimeSummary: { state: 'awaiting', queuedCount: 0, pendingAttentionCount: 1, unreadDone: false },
      }),
      makeConv({
        sessionId: 'week-chat',
        title: 'Week Chat',
        updatedAt: threeDaysAgo,
      }),
      makeConv({
        sessionId: 'old-empty-1',
        title: 'New conversation',
        messageCount: 0,
        updatedAt: twentyDaysAgo,
      }),
      makeConv({
        sessionId: 'old-empty-2',
        title: 'New conversation',
        messageCount: 0,
        updatedAt: twentyDaysAgo - 1_000,
      }),
      makeConv({
        sessionId: 'old-empty-3',
        title: 'New conversation',
        messageCount: 0,
        updatedAt: twentyDaysAgo - 2_000,
      }),
      makeConv({
        sessionId: 'sys-deleg',
        title: 'Delegation · Dr. Eggbot',
        purpose: 'call',
        updatedAt: hourAgo,
      }),
      makeConv({
        sessionId: 'arch-1',
        title: 'Archived Thread',
        archived: true,
        updatedAt: threeDaysAgo,
      }),
    ];

    const allTab = partitionProjectConversations({
      conversations: list,
      filterTab: 'all',
      activeSessionId: 'old-empty-2',
      nowMs: now,
    });
    assert.deepEqual(allTab.counts, { all: 6, active: 2, attention: 1, archived: 1 });
    assert.deepEqual(
      allTab.pinned.map((c) => c.sessionId),
      ['pinned-run'],
    );
    assert.deepEqual(
      allTab.recencyGroups.map((g) => g.bucket),
      ['today', 'last7Days', 'earlier'],
    );
    assert.deepEqual(
      allTab.systemRecords.map((c) => c.sessionId),
      ['sys-deleg'],
    );
    // Protects the active empty session (`old-empty-2`) and marks the other 2 redundant empties as removable.
    assert.deepEqual(
      allTab.removableEmpty.map((c) => c.sessionId),
      ['old-empty-1', 'old-empty-3'],
    );

    const hiddenEmptyTab = partitionProjectConversations({
      conversations: list,
      filterTab: 'all',
      activeSessionId: 'old-empty-2',
      hideRedundantEmpty: true,
      nowMs: now,
    });
    const visibleIds = hiddenEmptyTab.recencyGroups.flatMap((g) => g.items.map((c) => c.sessionId));
    assert.equal(hiddenEmptyTab.counts.all, 4);
    assert.equal(visibleIds.includes('old-empty-2'), true);
    assert.equal(visibleIds.includes('old-empty-1'), false);
    assert.equal(visibleIds.includes('old-empty-3'), false);
    assert.deepEqual(
      hiddenEmptyTab.removableEmpty.map((c) => c.sessionId),
      ['old-empty-1', 'old-empty-3'],
    );

    const fileScoped = partitionProjectConversations({
      conversations: list,
      filterTab: 'all',
      fileRelPathFilter: '04-Research/report.pdf',
      nowMs: now,
    });
    assert.equal(fileScoped.counts.all, 1);
    assert.equal(fileScoped.recencyGroups[0]?.items[0]?.sessionId, 'today-attn');

    const archivedTab = partitionProjectConversations({
      conversations: list,
      filterTab: 'archived',
      nowMs: now,
    });
    assert.equal(archivedTab.pinned.length, 0);
    assert.equal(archivedTab.archivedGroups[0]?.items[0]?.sessionId, 'arch-1');
  });

  it('builds safe Markdown filenames for saving conversations into project notes', () => {
    const fixedDate = new Date(2026, 11, 20);
    assert.equal(
      buildProjectConversationNoteFileName('港股创新药 ETF: Q4 / 估值?', fixedDate),
      '2026-12-20-港股创新药-ETF-Q4-估值.md',
    );
    assert.equal(buildProjectConversationNoteFileName('   ***   ', fixedDate), '2026-12-20-conversation.md');
    // Strips consecutive dots (`..` / ellipses) so host createProjectEntry never rejects with INVALID_FIELD
    const ellipsisName = buildProjectConversationNoteFileName('Q4 Draft... Analysis..final', fixedDate);
    assert.equal(ellipsisName.includes('..'), false);
    assert.equal(ellipsisName, '2026-12-20-Q4-Draft-Analysis-final.md');
    assert.equal(
      buildProjectConversationNoteFileName('Q4 Draft...', fixedDate, '195801'),
      '2026-12-20-Q4-Draft-195801.md',
    );
  });

  it('resolves BOT session version directly when present or via fallback lookup on legacy hosts', async () => {
    let calls = 0;
    const direct = await resolveBotSessionVersion({
      botId: 'bot-1',
      sessionId: 's1',
      knownVersion: 7,
      invokeFn: async () => {
        calls += 1;
        return [] as never;
      },
    });
    assert.equal(direct, 7);
    assert.equal(calls, 0);

    const fallback = await resolveBotSessionVersion({
      botId: 'bot-1',
      sessionId: 's1',
      knownVersion: undefined,
      invokeFn: async () => {
        calls += 1;
        return [{ id: 's1', version: 12 }] as never;
      },
    });
    assert.equal(fallback, 12);
    assert.equal(calls, 1);
  });
});
